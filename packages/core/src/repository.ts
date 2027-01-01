/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { castValue, isBlob, toOriginal } from "./cell";
import { ConflictError, NotFoundError, ValidationError } from "./errors";
import { listWhere, type ListQuery } from "./list-query";
import { SchemaIntrospector } from "./schema";
import { concat, quoteIdentifier, readPage } from "./sql";
import type { OriginalValues, RowEdit } from "./row-edit";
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

/** Edited columns of `row` that hold neither their original nor the submitted
 *  value, because someone else changed them. */
export function conflictingColumns(
  columns: Column[],
  row: Record<string, CellValue>,
  { data, originals = {} }: RowEdit,
): string[] {
  return columns
    .filter(
      (c) =>
        Object.hasOwn(data, c.name) &&
        Object.hasOwn(originals, c.name) &&
        !holds(row[c.name], originals[c.name]) &&
        !holds(row[c.name], castValue(data[c.name], c)),
    )
    .map((c) => c.name);
}

/** Whether a stored value is `value`, as far as an edit form can tell. */
function holds(stored: CellValue, value: CellValue): boolean {
  return !isBlob(stored) && toOriginal(stored) === toOriginal(value);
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

/** A value of a column and the number of rows that hold it. An integer beyond
 *  2^53 is a text, because some drivers round it. */
export interface FacetValue {
  value: Exclude<CellValue, Uint8Array>;
  count: number;
}

/** Longer texts are content rather than categories. */
const MAX_FACET_LENGTH = 200;

export class TableRepository {
  /** Without `schema`, each call reads the current schema. */
  constructor(
    private db: Database,
    private schema?: SchemaIntrospector,
  ) {}

  /** Paginated row listing, of every row unless `query` narrows it. */
  async getRows(
    tableName: string,
    page: number = 1,
    pageSize: number = 50,
    query?: ListQuery,
  ): Promise<RowResult> {
    if (page < 1) throw new ValidationError("Pages start at 1");
    const schema = this.introspector();
    const table = await schema.getTable(tableName);
    const { rowidAlias, ...list } = await this.listSql(schema, table, query);
    // A full table leaves no room for the rowid, but its rows can still be listed.
    const isFull = COLUMN_LIMITS.includes(table.columns.length);
    const { rows: found, ...counts } = await readPage<Record<string, CellValue>>(this.db, {
      ...list,
      ...(isFull && { columns: "*" }),
      limit: pageSize,
      offset: (page - 1) * pageSize,
    });
    const positioned = found.map((row) => splitRowid(row, isFull ? null : rowidAlias));
    return {
      columns: table.columns,
      rows: positioned.map(({ row }) => row),
      rowids: positioned.map(({ rowid }) => rowid),
      ...counts,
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
    const table = await this.getTable(tableName);
    return this.readRow(table, pkValues);
  }

  /** The row at a zero-based position of the list that `query` describes. The
   *  position shifts as rows come and go, so later reads and writes need the
   *  returned `rowid`. */
  async getRowAt(
    tableName: string,
    index: number,
    query?: ListQuery,
  ): Promise<PositionedRow> {
    const schema = this.introspector();
    const table = await schema.getTable(tableName);
    const { columns, rowidColumn, source, binds, orderBy, rowidAlias } =
      await this.listSql(schema, table, query);
    // A full table leaves no room for the rowid, so find that first.
    const isFull = COLUMN_LIMITS.includes(table.columns.length) && rowidAlias !== null;
    const found = await this.db
      .prepare(
        `SELECT ${isFull ? rowidColumn : columns} FROM ${source}${orderBy && ` ORDER BY ${orderBy}`} LIMIT 1 OFFSET ?`,
      )
      .bind(...binds, index)
      .first<Record<string, CellValue>>();
    if (!found) throw new NotFoundError(`Row not found in "${tableName}"`);
    const positioned = splitRowid(found, rowidAlias);
    if (!isFull) return positioned;
    const key = await this.rowKey(table, { rowid: positioned.rowid! });
    return { ...positioned, row: await this.selectRow(table, key, "*") };
  }

  /** The most common values of a column among the rows of `query`, without its
   *  own `in` filter: each count is what adding the value would show. Leaves out
   *  BLOBs and long texts. Reads every matching row unless an index covers them. */
  async getFacets(
    tableName: string,
    columnName: string,
    query: ListQuery,
    limit: number,
  ): Promise<{ values: FacetValue[]; hasMore: boolean }> {
    const table = await this.getTable(tableName);
    await this.introspector().assertColumn(table.name, columnName);
    const name = quoteIdentifier(columnName);
    const where = listWhere({
      ...query,
      filters: query.filters.filter((f) => f.op !== "in" || f.column.name !== columnName),
    });
    const isShown = `typeof(${name}) <> 'blob' AND coalesce(length(${name}), 0) <= ${MAX_FACET_LENGTH}`;
    const isLarge =
      `typeof(v) = 'integer' AND v NOT BETWEEN ${Number.MIN_SAFE_INTEGER} AND ${Number.MAX_SAFE_INTEGER}`;
    const values = await this.db
      .prepare(
        `SELECT CASE WHEN ${isLarge} THEN CAST(v AS TEXT) ELSE v END AS value, n AS count FROM (` +
          `SELECT ${name} AS v, count(*) AS n FROM ${quoteIdentifier(table.name)}` +
          `${where.sql ? `${where.sql} AND` : " WHERE"} ${isShown}` +
          " GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ?) ORDER BY n DESC, v",
      )
      .bind(...where.binds, limit + 1)
      .all<FacetValue>();
    return { values: values.slice(0, limit), hasMore: values.length > limit };
  }

  /** SQL that lists rows in a stable order. `rowidAlias` names the extra column
   *  that identifies a row of a table without a primary key. */
  private async listSql(schema: SchemaIntrospector, table: Table, query?: ListQuery) {
    const names = await allColumnNames(schema, table);
    const rowid = rowidName(table, names);
    let rowidColumn = "";
    let rowidAlias: string | null = null;
    if (rowid && table.primaryKey.length === 0) {
      rowidAlias = "_rowid";
      while (names.has(rowidAlias)) rowidAlias = `_${rowidAlias}`;
      // As text, a rowid beyond 2^53 survives drivers that round integers.
      rowidColumn = `CAST(${rowid} AS TEXT) AS ${quoteIdentifier(rowidAlias)}`;
    }

    const where = query ? listWhere(query) : { sql: "", binds: [] };
    // A full table is read with and without its rowid. SQLite could pick another
    // index for each, so the order must be explicit for positions to agree.
    const isFull = COLUMN_LIMITS.includes(table.columns.length);
    const defaultOrder = rowidAlias && isFull ? rowid! : "";
    return {
      columns: rowidColumn ? `${rowidColumn}, *` : "*",
      rowidColumn,
      source: quoteIdentifier(table.name) + where.sql,
      binds: where.binds,
      orderBy: query?.sort ? orderBySql(table, query.sort, rowid) : defaultOrder,
      rowidAlias,
    };
  }

  /** Insert a row. Returns it via `RETURNING *` so callers and `afterInsert`
   *  hooks see auto-generated values regardless of PK affinity. Empty-string
   *  values are skipped (lets columns fall through to their DEFAULT), and so
   *  are generated columns. */
  async insertRow(
    tableName: string,
    data: Record<string, string>,
  ): Promise<Record<string, CellValue>> {
    const table = await this.getTable(tableName);
    const columnMap = new Map(table.columns.map((c) => [c.name, c]));

    const entries = Object.entries(data).filter(
      ([key, val]) => columnMap.get(key)?.isGenerated === false && val !== "",
    );

    if (entries.length === 0) {
      throw new ValidationError("No valid columns to insert");
    }

    const cols = entries.map(([k]) => quoteIdentifier(k)).join(", ");
    const placeholders = entries.map(() => "?").join(", ");
    const values = entries.map(([k, v]) => castValue(v, columnMap.get(k)!));

    const [inserted] = await this.db
      .prepare(
        `INSERT INTO ${quoteIdentifier(table.name)} (${cols}) VALUES (${placeholders}) RETURNING *`,
      )
      .bind(...values)
      .all<Record<string, CellValue>>();
    if (!inserted) throw ignoredWrite();
    return inserted;
  }

  /** Update a row from form strings, returning the effective patch: the written
   *  columns with their values cast to each column's type. PK and generated
   *  columns in `data` are ignored.
   *
   *  With `originals`, a column is written only while it still holds its
   *  original value. Otherwise nothing is written and a `ConflictError` names
   *  the columns that changed. A column that already holds the submitted value
   *  is left alone. A BLOB is never overwritten.
   *
   *  A virtual table does not report whether the write matched. There, losing a
   *  race to a concurrent change writes nothing but passes for success. */
  async updateRow(
    tableName: string,
    pkValues: Record<string, string>,
    data: Record<string, string>,
    originals: OriginalValues = {},
  ): Promise<RowPatch> {
    const table = await this.getTable(tableName);
    const settable = table.columns.filter(
      (c) =>
        !table.primaryKey.includes(c.name) &&
        !c.isGenerated &&
        Object.hasOwn(data, c.name),
    );
    if (settable.length === 0) {
      throw new ValidationError("No valid columns to update");
    }

    const key = await this.rowKey(table, pkValues);
    const { row, fingerprint } = await this.readState(table, key, settable);
    // A column that already holds the submitted value needs no write.
    const columns = settable.filter(
      (c) =>
        !Object.hasOwn(originals, c.name) ||
        !holds(row[c.name], castValue(data[c.name], c)),
    );
    if (columns.length === 0) return {};

    const conflicts = conflictingColumns(columns, row, { data, originals });
    if (conflicts.length > 0) throw new ConflictError(conflicts);
    const blob = columns.find((c) => isBlob(row[c.name]));
    if (blob) {
      throw new ValidationError(`"${blob.name}" holds a BLOB, which a form cannot edit`);
    }

    const values = columns.map((c) => castValue(data[c.name], c));
    const patch = Object.fromEntries(columns.map((c, i) => [c.name, values[i]]));
    const unchanged: RowKey = {
      sql: `${key.sql} AND ${fingerprintSql(settable)} = ?`,
      binds: [...key.binds, fingerprint],
    };
    const sql = `UPDATE ${quoteIdentifier(table.name)}
      SET ${columns.map((c) => `${quoteIdentifier(c.name)} = ?`).join(", ")} WHERE ${unchanged.sql}`;
    const binds = [...values, ...unchanged.binds];

    const matched = await this.runReturning(sql, binds);
    if (matched) return patch;
    if (matched === null) {
      await this.db.prepare(sql).bind(...binds).run();
      return patch;
    }
    if (await this.exists(table, unchanged)) throw ignoredWrite();

    const current = await this.readRow(table, pkValues);
    throw new ConflictError(conflictingColumns(columns, current, { data, originals }));
  }

  /** Update the existing row at `pkValues`, writing only the provided columns
   *  and leaving every column absent from `values` untouched. PK columns come
   *  from `pkValues`, never from `values`. Values are written as-is — callers
   *  pass typed cell values, not the form strings `insertRow`/`updateRow` cast.
   *
   *  Unknown and generated columns are rejected, not dropped, so a typo can't
   *  silently skip a write. Operates only on a row that exists: a missing PK
   *  throws rather than inventing a row. Returns the effective patch written —
   *  the given values minus the ignored PK columns. */
  async patchRow(
    tableName: string,
    pkValues: Record<string, string>,
    values: Record<string, CellValue>,
  ): Promise<RowPatch> {
    const table = await this.getTable(tableName);
    assertPrimaryKey(table, tableName);

    const columnMap = new Map(table.columns.map((c) => [c.name, c]));
    const pkSet = new Set(table.primaryKey);

    const unknown = Object.keys(values).filter((key) => !columnMap.has(key));
    if (unknown.length > 0) {
      throw new ValidationError(
        `Unknown column(s) for "${tableName}": ${unknown.join(", ")}`,
      );
    }
    const generated = Object.keys(values).filter((key) => columnMap.get(key)!.isGenerated);
    if (generated.length > 0) {
      throw new ValidationError(
        `Generated column(s) of "${tableName}" cannot be written: ${generated.join(", ")}`,
      );
    }

    const entries = Object.entries(values).filter(([key]) => !pkSet.has(key));
    if (entries.length === 0) {
      throw new ValidationError("No valid columns to write");
    }

    const tooBig = entries.find(
      ([, v]) => typeof v === "bigint" && BigInt.asIntN(64, v) !== v,
    );
    if (tooBig) {
      throw new ValidationError(`"${tooBig[0]}" does not fit a 64-bit integer`);
    }

    // D1 cannot bind a bigint. The cast keeps it an integer in any column.
    const setClause = entries
      .map(([k, v]) => `${quoteIdentifier(k)} = ${typeof v === "bigint" ? "CAST(? AS INTEGER)" : "?"}`)
      .join(", ");
    const setValues = entries.map(([, v]) => (typeof v === "bigint" ? String(v) : v));
    const whereBinds = table.primaryKey.map((col) => pkValues[col]);

    const updated = await this.db
      .prepare(
        `UPDATE ${quoteIdentifier(table.name)} SET ${setClause} WHERE ${pkWhere(table.primaryKey)} RETURNING *`,
      )
      .bind(...setValues, ...whereBinds)
      .all();

    if (updated.length === 0) {
      await this.readRow(table, pkValues);
      throw ignoredWrite();
    }

    return Object.fromEntries(entries);
  }

  /** Whether a row exists. */
  async hasRow(
    tableName: string,
    pkValues: Record<string, string>,
  ): Promise<boolean> {
    const table = await this.getTable(tableName);
    return this.exists(table, await this.rowKey(table, pkValues));
  }

  /** Delete a single row, returning whether it still existed. */
  async deleteRow(
    tableName: string,
    pkValues: Record<string, string>,
  ): Promise<boolean> {
    const table = await this.getTable(tableName);
    return this.removeRow(table, pkValues);
  }

  /** Delete multiple rows by encoded PK strings. Each delete is a separate
   *  statement rather than one transaction, so on D1 this is N round-trips. A
   *  row that fails does not stop the others. */
  async bulkDelete(
    tableName: string,
    encodedPks: string[],
  ): Promise<BulkDeleteResult> {
    const table = await this.getTable(tableName);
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

  private getTable(name: string): Promise<Table> {
    return this.introspector().getTable(name);
  }

  private introspector(): SchemaIntrospector {
    return this.schema ?? new SchemaIntrospector(this.db);
  }

  private async readRow(
    table: Table,
    pkValues: Record<string, string>,
  ): Promise<Record<string, CellValue>> {
    return this.selectRow(table, await this.rowKey(table, pkValues), "*");
  }

  private async selectRow(
    table: Table,
    key: RowKey,
    select: string,
  ): Promise<Record<string, CellValue>> {
    const row = await this.db
      .prepare(`SELECT ${select} FROM ${quoteIdentifier(table.name)} WHERE ${key.sql}`)
      .bind(...key.binds)
      .first<Record<string, CellValue>>();
    if (!row) {
      throw new NotFoundError(
        `Row not found in "${table.name}"`,
        `Key: ${JSON.stringify(key.binds)}`,
      );
    }
    return row;
  }

  /** Read `columns` of a row with their fingerprint, in one statement so that
   *  both describe the same moment. */
  private async readState(
    table: Table,
    key: RowKey,
    columns: Column[],
  ): Promise<{ row: Record<string, CellValue>; fingerprint: CellValue }> {
    let alias = "_fingerprint";
    while (columns.some((c) => c.name.toLowerCase() === alias)) alias = `_${alias}`;

    // Not `*`: a table at SQLite's column limit leaves no room for the alias.
    const names = columns.map((c) => quoteIdentifier(c.name)).join(", ");
    const { [alias]: fingerprint, ...row } = await this.selectRow(
      table,
      key,
      `${names}, ${fingerprintSql(columns)} AS ${quoteIdentifier(alias)}`,
    );
    return { row, fingerprint };
  }

  private async exists(table: Table, key: RowKey): Promise<boolean> {
    const hit = await this.db
      .prepare(`SELECT 1 AS hit FROM ${quoteIdentifier(table.name)} WHERE ${key.sql}`)
      .bind(...key.binds)
      .first();
    return hit !== null;
  }

  /** Delete one row, returning false when it does not exist. */
  private async removeRow(
    table: Table,
    pkValues: Record<string, string>,
  ): Promise<boolean> {
    const key = await this.rowKey(table, pkValues);
    const sql = `DELETE FROM ${quoteIdentifier(table.name)} WHERE ${key.sql}`;

    const matched = await this.runReturning(sql, key.binds);
    if (matched) return true;
    if (!(await this.exists(table, key))) return false;
    if (matched === null) {
      await this.db.prepare(sql).bind(...key.binds).run();
      if (!(await this.exists(table, key))) return true;
    }
    throw ignoredWrite();
  }

  /** Run a write and return whether it changed a row. Returns null, without
   *  writing, for a virtual table: SQLite cannot report its changed rows.
   *  Reading all rows runs the statement to its end, where SQLite checks
   *  deferred constraints. */
  private async runReturning(
    sql: string,
    binds: unknown[],
  ): Promise<boolean | null> {
    try {
      const rows = await this.db
        .prepare(`${sql} RETURNING 1 AS hit`)
        .bind(...binds)
        .all();
      return rows.length > 0;
    } catch (err) {
      if (/RETURNING is not available on virtual tables/.test(String(err))) {
        return null;
      }
      throw err;
    }
  }

  /** Condition that selects one row by primary key, or by rowid without one. */
  private async rowKey(
    table: Table,
    pkValues: Record<string, string>,
  ): Promise<RowKey> {
    if (table.primaryKey.length > 0) {
      return {
        sql: pkWhere(table.primaryKey),
        binds: table.primaryKey.map((col) => pkValues[col]),
      };
    }
    const rowid = rowidName(table, await allColumnNames(this.introspector(), table));
    if (!rowid || pkValues.rowid === undefined) {
      throw new ValidationError(`Table "${table.name}" has no primary key`);
    }
    return { sql: `${rowid} = ?`, binds: [pkValues.rowid] };
  }
}

/** Lowercase names of all columns, hidden ones included. */
async function allColumnNames(schema: SchemaIntrospector, table: Table): Promise<Set<string>> {
  const names = await schema.getColumnNames(table.name);
  return new Set(names.map((name) => name.toLowerCase()));
}

interface RowKey {
  sql: string;
  binds: CellValue[];
}

/** Most result columns, and most ORDER BY terms, that D1 and SQLite allow. */
const COLUMN_LIMITS = [100, 2000];

/** Sort by a column, with a tie-breaker that makes the order stable. The rowid
 *  comes first, because every index ends with it: in the same direction, SQLite
 *  can read an index on the column without sorting. Without any key, as in a
 *  view, all columns break the tie, compared exactly whatever their collation. */
function orderBySql(
  table: Table,
  { column, isDescending }: NonNullable<ListQuery["sort"]>,
  rowid: string | null,
): string {
  const ties = rowid
    ? [rowid]
    : table.primaryKey.length > 0
      ? table.primaryKey.filter((name) => name !== column.name).map(quoteIdentifier)
      : exactTies(table.columns, column);
  return [quoteIdentifier(column.name), ...ties]
    .map((term) => (isDescending ? `${term} DESC` : term))
    .join(", ");
}

/** Every column, compared exactly. The sorted one comes last, so that SQLite can
 *  still read an index on it and the columns after it. */
function exactTies(columns: Column[], sorted: Column): string[] {
  const others = columns.filter((c) => c.name !== sorted.name);
  // A full table leaves no room to repeat the sorted column.
  const ties = COLUMN_LIMITS.includes(columns.length) ? others : [...others, sorted];
  return ties.map((c) => `${quoteIdentifier(c.name)} COLLATE BINARY`);
}

/** Separate the rowid column, if there is one, from the row's own columns. */
function splitRowid(
  found: Record<string, CellValue>,
  alias: string | null,
): PositionedRow {
  if (!alias) return { rowid: null, row: found };
  const { [alias]: rowid, ...row } = found;
  return { rowid: String(rowid), row };
}

/** The name that reaches the rowid of a table, or null. A column can shadow
 *  each of SQLite's three names for it. */
function rowidName(table: Table, columnNames: Set<string>): string | null {
  if (!table.hasRowid) return null;
  return ["rowid", "_rowid_", "oid"].find((name) => !columnNames.has(name)) ?? null;
}

/** SQL for the exact stored state of `columns` as one BLOB. A driver may round
 *  integers and replace invalid UTF-8, so its values cannot tell whether a
 *  column changed. One value also keeps the statement within D1's limit of 100
 *  parameters. */
function fingerprintSql(columns: Column[]): string {
  const parts = columns.map(({ name }) => {
    const col = quoteIdentifier(name);
    // The byte length keeps text apart from what follows it. 20 digits tell
    // any two REAL values apart.
    return `CASE typeof(${col})
      WHEN 'text' THEN 't' || length(CAST(${col} AS BLOB)) || ':' || ${col}
      WHEN 'integer' THEN 'i' || ${col} || ';'
      WHEN 'real' THEN printf('r%!.20g;', ${col})
      ELSE typeof(${col}) END`;
  });
  return `CAST(${concat(parts)} AS BLOB)`;
}

/** SQLite skipped the write without an error. */
function ignoredWrite(): Error {
  return new Error(
    "The database rejected the change, because of a constraint or a trigger",
  );
}

function pkWhere(primaryKey: string[]): string {
  return primaryKey.map((col) => `${quoteIdentifier(col)} = ?`).join(" AND ");
}

function assertPrimaryKey(table: Table, tableName: string): void {
  if (table.primaryKey.length === 0) {
    throw new ValidationError(`Table "${tableName}" has no primary key`);
  }
}
