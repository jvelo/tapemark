/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { NotFoundError, ValidationError } from "./errors";
import { SchemaIntrospector } from "./schema";
import type { CellValue, Column, Database, RowPatch, RowResult, Table } from "./types";

export function encodePk(
  primaryKey: string[],
  row: Record<string, unknown>,
): string {
  return primaryKey
    .map((col) => encodeURIComponent(String(row[col] ?? "")))
    .join(",");
}

export function decodePk(
  primaryKey: string[],
  encoded: string,
): Record<string, string> {
  const parts = encoded.split(",").map(decodeURIComponent);
  const result: Record<string, string> = {};
  for (let i = 0; i < primaryKey.length; i++) {
    result[primaryKey[i]] = parts[i] ?? "";
  }
  return result;
}

const DECIMAL = /^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i;

/** Cast a form string to the value to bind for `column`. Text that is not a
 *  plain decimal number stays text, as it does in SQLite. An integer beyond the
 *  safe range also stays text: column affinity converts it without loss, and D1
 *  cannot bind a bigint. */
export function castValue(value: string, column: Column): CellValue {
  if (value === "" && column.nullable) return null;
  const isNumeric =
    column.affinity === "integer" ||
    column.affinity === "real" ||
    column.affinity === "numeric";
  if (!isNumeric || !DECIMAL.test(value)) return value;

  const n = Number(value);
  return isUnsafeInteger(n) ? value : n;
}

/** Whether `n` is beyond the range where a number holds every integer exactly. */
function isUnsafeInteger(n: number): boolean {
  return Number.isInteger(n) ? !Number.isSafeInteger(n) : !Number.isFinite(n);
}

export class TableRepository {
  private schema: SchemaIntrospector;

  constructor(private db: Database) {
    this.schema = new SchemaIntrospector(db);
  }

  /** Paginated row listing. */
  async getRows(
    tableName: string,
    page: number = 1,
    pageSize: number = 50,
  ): Promise<RowResult> {
    const table = await this.schema.getTable(tableName);
    const offset = (page - 1) * pageSize;

    const countRow = await this.db
      .prepare(`SELECT COUNT(*) as cnt FROM "${tableName}"`)
      .first<{ cnt: number }>();
    const total = countRow?.cnt ?? 0;

    const rows = await this.db
      .prepare(`SELECT * FROM "${tableName}" LIMIT ? OFFSET ?`)
      .bind(pageSize, offset)
      .all();

    return {
      columns: table.columns,
      rows: rows as Record<string, CellValue>[],
      total,
      page,
      pageSize,
    };
  }

  /** Single row by primary key values. */
  async getRow(
    tableName: string,
    pkValues: Record<string, string>,
  ): Promise<Record<string, CellValue>> {
    const table = await this.schema.getTable(tableName);
    assertPrimaryKey(table, tableName);

    const where = pkWhere(table.primaryKey);
    const binds = table.primaryKey.map((col) => pkValues[col]);

    const row = await this.db
      .prepare(`SELECT * FROM "${tableName}" WHERE ${where}`)
      .bind(...binds)
      .first();

    if (!row) {
      throw new NotFoundError(
        `Row not found in "${tableName}"`,
        `PK: ${JSON.stringify(pkValues)}`,
      );
    }

    return row as Record<string, CellValue>;
  }

  /** Insert a row. Returns it via `RETURNING *` so callers and `afterInsert`
   *  hooks see auto-generated values regardless of PK affinity. Empty-string
   *  values are skipped (lets columns fall through to their DEFAULT). */
  async insertRow(
    tableName: string,
    data: Record<string, string>,
  ): Promise<Record<string, CellValue>> {
    const table = await this.schema.getTable(tableName);
    const columnMap = new Map(table.columns.map((c) => [c.name, c]));

    const entries = Object.entries(data).filter(
      ([key, val]) => columnMap.has(key) && val !== "",
    );

    if (entries.length === 0) {
      throw new ValidationError("No valid columns to insert");
    }

    const cols = entries.map(([k]) => `"${k}"`).join(", ");
    const placeholders = entries.map(() => "?").join(", ");
    const values = entries.map(([k, v]) => castValue(v, columnMap.get(k)!));

    const inserted = await this.db
      .prepare(
        `INSERT INTO "${tableName}" (${cols}) VALUES (${placeholders}) RETURNING *`,
      )
      .bind(...values)
      .first<Record<string, CellValue>>();

    // Fallback only guards against adapters that drop the RETURNING rowset.
    return inserted ?? (data as Record<string, CellValue>);
  }

  /** Update a row, returning the effective patch written: the non-PK columns
   *  with their values cast to each column's type — the values the database
   *  actually stored, not the raw form strings. PK columns in data are ignored. */
  async updateRow(
    tableName: string,
    pkValues: Record<string, string>,
    data: Record<string, string>,
  ): Promise<RowPatch> {
    const table = await this.schema.getTable(tableName);
    const pkSet = new Set(table.primaryKey);
    const columnMap = new Map(table.columns.map((c) => [c.name, c]));

    const entries = Object.entries(data).filter(
      ([key]) => columnMap.has(key) && !pkSet.has(key),
    );

    if (entries.length === 0) {
      throw new ValidationError("No valid columns to update");
    }

    const setClause = entries.map(([k]) => `"${k}" = ?`).join(", ");
    const setValues = entries.map(([k, v]) => castValue(v, columnMap.get(k)!));
    const whereBinds = table.primaryKey.map((col) => pkValues[col]);

    await this.db
      .prepare(
        `UPDATE "${tableName}" SET ${setClause} WHERE ${pkWhere(table.primaryKey)}`,
      )
      .bind(...setValues, ...whereBinds)
      .run();

    return Object.fromEntries(entries.map(([k], i) => [k, setValues[i]]));
  }

  /** Update the existing row at `pkValues`, writing only the provided columns
   *  and leaving every column absent from `values` untouched. PK columns come
   *  from `pkValues`, never from `values`. Values bind as-is — callers pass
   *  typed cell values, not the form strings `insertRow`/`updateRow` cast.
   *
   *  Unknown columns are rejected, not dropped, so a typo can't silently skip a
   *  write. Operates only on a row that exists: a missing PK throws rather than
   *  inventing a row. Returns the effective patch written — the given values
   *  minus the ignored PK columns. */
  async patchRow(
    tableName: string,
    pkValues: Record<string, string>,
    values: Record<string, CellValue>,
  ): Promise<RowPatch> {
    const table = await this.schema.getTable(tableName);
    assertPrimaryKey(table, tableName);

    const columnMap = new Map(table.columns.map((c) => [c.name, c]));
    const pkSet = new Set(table.primaryKey);

    const unknown = Object.keys(values).filter((key) => !columnMap.has(key));
    if (unknown.length > 0) {
      throw new ValidationError(
        `Unknown column(s) for "${tableName}": ${unknown.join(", ")}`,
      );
    }

    const entries = Object.entries(values).filter(([key]) => !pkSet.has(key));
    if (entries.length === 0) {
      throw new ValidationError("No valid columns to write");
    }

    const setClause = entries.map(([k]) => `"${k}" = ?`).join(", ");
    const setValues = entries.map(([, v]) => v);
    const whereBinds = table.primaryKey.map((col) => pkValues[col]);

    const updated = await this.db
      .prepare(
        `UPDATE "${tableName}" SET ${setClause} WHERE ${pkWhere(table.primaryKey)} RETURNING *`,
      )
      .bind(...setValues, ...whereBinds)
      .first();

    if (!updated) {
      throw new NotFoundError(
        `Row not found in "${tableName}"`,
        `PK: ${JSON.stringify(pkValues)}`,
      );
    }

    return Object.fromEntries(entries);
  }

  /** Delete a single row by primary key. */
  async deleteRow(
    tableName: string,
    pkValues: Record<string, string>,
  ): Promise<void> {
    const table = await this.schema.getTable(tableName);
    assertPrimaryKey(table, tableName);

    const whereBinds = table.primaryKey.map((col) => pkValues[col]);

    await this.db
      .prepare(
        `DELETE FROM "${tableName}" WHERE ${pkWhere(table.primaryKey)}`,
      )
      .bind(...whereBinds)
      .run();
  }

  /** Delete multiple rows by encoded PK strings. Each delete is a separate
   *  statement rather than one transaction, so on D1 this is N round-trips and
   *  a mid-way failure leaves the already-deleted rows committed. */
  async bulkDelete(
    tableName: string,
    encodedPks: string[],
  ): Promise<number> {
    const table = await this.schema.getTable(tableName);
    assertPrimaryKey(table, tableName);

    let deleted = 0;
    for (const encoded of encodedPks) {
      const pkValues = decodePk(table.primaryKey, encoded);
      await this.db
        .prepare(
          `DELETE FROM "${tableName}" WHERE ${pkWhere(table.primaryKey)}`,
        )
        .bind(...table.primaryKey.map((col) => pkValues[col]))
        .run();
      deleted++;
    }
    return deleted;
  }
}

function pkWhere(primaryKey: string[]): string {
  return primaryKey.map((col) => `"${col}" = ?`).join(" AND ");
}

function assertPrimaryKey(table: Table, tableName: string): void {
  if (table.primaryKey.length === 0) {
    throw new ValidationError(`Table "${tableName}" has no primary key`);
  }
}
