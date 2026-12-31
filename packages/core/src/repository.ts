/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { isBlob, toFormValue } from "./cell";
import { ConflictError, NotFoundError, ValidationError } from "./errors";
import { SchemaIntrospector } from "./schema";
import type { OriginalValues } from "./row-edit";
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

/** Outcome of a bulk delete. */
export interface BulkDeleteResult {
  /** Primary key values of each row that was deleted. */
  deleted: Record<string, string>[];
  /** Error message for each row the database refused to delete. */
  failures: string[];
}

/** A row found by its position in the table. */
export interface PositionedRow {
  /** Null when the table does not expose one, as for a view. */
  rowid: string | null;
  row: Record<string, CellValue>;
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

  /** Single row by primary key values. A table without a primary key takes
   *  `{ rowid }` instead, here and in `updateRow` and `deleteRow`. */
  async getRow(
    tableName: string,
    pkValues: Record<string, string>,
  ): Promise<Record<string, CellValue>> {
    const table = await this.schema.getTable(tableName);
    return this.readRow(table, pkValues);
  }

  /** The row at a zero-based position. The position shifts as rows come and
   *  go, so later reads and writes need the returned `rowid`. */
  async getRowAt(tableName: string, index: number): Promise<PositionedRow> {
    const table = await this.schema.getTable(tableName);
    const rowid = rowidName(table);
    let alias = "_rowid";
    while (table.columns.some((c) => c.name.toLowerCase() === alias)) {
      alias = `_${alias}`;
    }
    // As text, a rowid beyond 2^53 survives drivers that round integers.
    const select = rowid ? `CAST(${rowid} AS TEXT) AS "${alias}", *` : "*";

    const found = await this.db
      .prepare(`SELECT ${select} FROM "${tableName}" LIMIT 1 OFFSET ?`)
      .bind(index)
      .first<Record<string, CellValue>>();
    if (!found) throw new NotFoundError(`Row not found in "${tableName}"`);

    const { [alias]: id, ...row } = found;
    return rowid ? { rowid: String(id), row } : { rowid: null, row: found };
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

  /** Update a row from form strings, returning the effective patch: the written
   *  columns with their values cast to each column's type. PK columns in `data`
   *  are ignored.
   *
   *  With `originals`, a column is written only while it still holds its
   *  original value. Otherwise nothing is written and a `ConflictError` names
   *  the columns that changed. A column that already holds the submitted value
   *  is left alone. A BLOB is never overwritten. */
  async updateRow(
    tableName: string,
    pkValues: Record<string, string>,
    data: Record<string, string>,
    originals: OriginalValues = {},
  ): Promise<RowPatch> {
    const table = await this.schema.getTable(tableName);
    const settable = table.columns.filter(
      (c) => !table.primaryKey.includes(c.name) && Object.hasOwn(data, c.name),
    );
    if (settable.length === 0) {
      throw new ValidationError("No valid columns to update");
    }

    const row = await this.readRow(table, pkValues);
    const hasOriginal = (c: Column) => Object.hasOwn(originals, c.name);
    const columns = settable.filter(
      (c) =>
        !hasOriginal(c) ||
        isBlob(row[c.name]) ||
        (toFormValue(row[c.name]) ?? "") !== data[c.name],
    );
    if (columns.length === 0) return {};
    assertUnchanged(columns.filter(hasOriginal), row, originals);
    assertNoBlob(columns, row);

    const values = columns.map((c) => castValue(data[c.name], c));
    const guards = columns.map((c) =>
      hasOriginal(c) && isExact(row[c.name])
        ? { sql: `"${c.name}" IS ? COLLATE BINARY`, binds: [row[c.name]] }
        : { sql: `typeof("${c.name}") <> 'blob'`, binds: [] },
    );
    const key = rowKey(table, pkValues);
    const updated = await this.writeRow(
      `UPDATE "${tableName}" SET ${columns.map((c) => `"${c.name}" = ?`).join(", ")}
       WHERE ${[key, ...guards].map((part) => part.sql).join(" AND ")}`,
      [...values, ...key.binds, ...guards.flatMap((guard) => guard.binds)],
    );
    if (!updated) {
      // The row changed between the read and the write.
      const current = await this.readRow(table, pkValues);
      assertUnchanged(columns.filter(hasOriginal), current, originals);
      assertNoBlob(columns, current);
      throw new ConflictError(columns.map((c) => c.name));
    }

    return Object.fromEntries(columns.map((c, i) => [c.name, values[i]]));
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

  /** Delete a single row, returning whether it still existed. */
  async deleteRow(
    tableName: string,
    pkValues: Record<string, string>,
  ): Promise<boolean> {
    const table = await this.schema.getTable(tableName);
    return this.removeRow(table, pkValues);
  }

  /** Delete multiple rows by encoded PK strings. Each delete is a separate
   *  statement rather than one transaction, so on D1 this is N round-trips. A
   *  row that fails does not stop the others. */
  async bulkDelete(
    tableName: string,
    encodedPks: string[],
  ): Promise<BulkDeleteResult> {
    const table = await this.schema.getTable(tableName);
    assertPrimaryKey(table, tableName);

    const result: BulkDeleteResult = { deleted: [], failures: [] };
    for (const encoded of encodedPks) {
      try {
        const pkValues = decodePk(table.primaryKey, encoded);
        if (await this.removeRow(table, pkValues)) result.deleted.push(pkValues);
      } catch (err) {
        result.failures.push(err instanceof Error ? err.message : String(err));
      }
    }
    return result;
  }

  private async readRow(
    table: Table,
    pkValues: Record<string, string>,
  ): Promise<Record<string, CellValue>> {
    const key = rowKey(table, pkValues);
    const row = await this.db
      .prepare(`SELECT * FROM "${table.name}" WHERE ${key.sql}`)
      .bind(...key.binds)
      .first<Record<string, CellValue>>();

    if (!row) {
      throw new NotFoundError(
        `Row not found in "${table.name}"`,
        `PK: ${JSON.stringify(pkValues)}`,
      );
    }
    return row;
  }

  private async removeRow(
    table: Table,
    pkValues: Record<string, string>,
  ): Promise<boolean> {
    const key = rowKey(table, pkValues);
    return this.writeRow(`DELETE FROM "${table.name}" WHERE ${key.sql}`, key.binds);
  }

  /** Run a write that targets one row, returning whether it matched. */
  private async writeRow(sql: string, binds: CellValue[]): Promise<boolean> {
    try {
      const hit = await this.db
        .prepare(`${sql} RETURNING 1 AS hit`)
        .bind(...binds)
        .first();
      return hit !== null;
    } catch (err) {
      if (!/RETURNING is not available on virtual tables/.test(String(err))) {
        throw err;
      }
      // Virtual tables such as FTS5 cannot report the match.
      await this.db.prepare(sql).bind(...binds).run();
      return true;
    }
  }
}

/** Condition that selects one row by primary key, or by rowid without one. */
function rowKey(
  table: Table,
  pkValues: Record<string, string>,
): { sql: string; binds: string[] } {
  if (table.primaryKey.length > 0) {
    return {
      sql: pkWhere(table.primaryKey),
      binds: table.primaryKey.map((col) => pkValues[col]),
    };
  }
  const rowid = rowidName(table);
  if (!rowid || pkValues.rowid === undefined) {
    throw new ValidationError(`Table "${table.name}" has no primary key`);
  }
  return { sql: `${rowid} = ?`, binds: [pkValues.rowid] };
}

/** The name that reaches the rowid of a table without a primary key, or null.
 *  A user column can shadow each of SQLite's three names for it. Such a table
 *  always has a rowid, because WITHOUT ROWID requires a primary key. */
function rowidName(table: Table): string | null {
  if (table.kind === "view" || table.primaryKey.length > 0) return null;
  const taken = new Set(table.columns.map((c) => c.name.toLowerCase()));
  return ["rowid", "_rowid_", "oid"].find((name) => !taken.has(name)) ?? null;
}

/** Whether binding a value back matches the stored one. A driver may have
 *  rounded a large integer, or replaced text that is not valid UTF-8. */
function isExact(value: CellValue): boolean {
  if (typeof value === "number") return !isUnsafeInteger(value);
  return typeof value !== "string" || !value.includes("\uFFFD");
}

function assertUnchanged(
  columns: Column[],
  row: Record<string, CellValue>,
  originals: OriginalValues,
): void {
  const changed = columns.filter(
    ({ name }) => isBlob(row[name]) || toFormValue(row[name]) !== originals[name],
  );
  if (changed.length > 0) throw new ConflictError(changed.map((c) => c.name));
}

function assertNoBlob(columns: Column[], row: Record<string, CellValue>): void {
  const blobs = columns.filter((c) => isBlob(row[c.name]));
  if (blobs.length === 0) return;
  const names = blobs.map((c) => `"${c.name}"`).join(", ");
  throw new ValidationError(`${names} holds a BLOB, which a form cannot edit`);
}

function pkWhere(primaryKey: string[]): string {
  return primaryKey.map((col) => `"${col}" = ?`).join(" AND ");
}

function assertPrimaryKey(table: Table, tableName: string): void {
  if (table.primaryKey.length === 0) {
    throw new ValidationError(`Table "${tableName}" has no primary key`);
  }
}
