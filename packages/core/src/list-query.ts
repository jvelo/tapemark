/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { castValue, isDecimal } from "./cell";
import { concat, quoteIdentifier } from "./sql";
import type { CellValue, Column } from "./types";

/** Filter operators. `sql` compares a column with one value. */
export const FILTER_OPS = {
  eq: { label: "=", sql: "=" },
  // Unlike `<>`, this keeps NULL rows.
  ne: { label: "≠", sql: "IS NOT" },
  contains: { label: "contains" },
  gt: { label: ">", sql: ">" },
  gte: { label: "≥", sql: ">=" },
  lt: { label: "<", sql: "<" },
  lte: { label: "≤", sql: "<=" },
  null: { label: "is null" },
  notnull: { label: "is not null" },
} satisfies Record<string, { label: string; sql?: string }>;

export type FilterOp = keyof typeof FILTER_OPS;

export interface ColumnFilter {
  column: Column;
  op: FilterOp;
  /** Ignored by `null` and `notnull`. */
  value: string;
}

/** Which rows a list shows, and in what order. */
export interface ListQuery {
  sort?: { column: Column; isDescending: boolean };
  filters: ColumnFilter[];
  /** Text to find in any of `searchColumns`. */
  search: string;
  searchColumns: Column[];
}

/** URL parameters of a {@link ListQuery}: `sort`, `dir`, `q` and
 *  `where.<column>.<op>`. */
export type ListParams = Record<string, string>;

/** Keeps a statement well inside D1's limit of 100 parameters. */
const MAX_FILTERS = 20;

/** The entries of a query string or a form body that belong to a list. */
export function pickListParams(source: Record<string, unknown> = {}): ListParams {
  const params: ListParams = {};
  for (const [key, value] of Object.entries(source)) {
    const isListKey = ["sort", "dir", "q"].includes(key) || key.startsWith("where.");
    if (isListKey && typeof value === "string") params[key] = value;
  }
  return params;
}

/** The parameter for a filter submitted as separate form fields. */
export function filterParam(column: string, op: string, value: string): ListParams {
  if (op === "contains" && value === "") return {};
  return { [`where.${column}.${op}`]: op === "null" || op === "notnull" ? "1" : value };
}

/** Link to a page of a list. */
export function listUrl(path: string, params: ListParams, page = 1): string {
  const query = new URLSearchParams({ ...params, ...(page > 1 && { page: String(page) }) });
  return `${path}?${query}`.replace(/\?$/, "");
}

export function searchableColumns(columns: Column[]): Column[] {
  // The computed columns of a view have no type, and often hold text.
  return columns.filter((c) => c.affinity === "text" || c.rawType === "");
}

/** Read the list parameters of a query string. Only `columns` can be named.
 *  `params` holds the valid parameters, `ignored` explains the others. */
export function parseListQuery(
  source: Record<string, string>,
  columns: Column[],
): { query: ListQuery; params: ListParams; ignored: string[] } {
  const byName = new Map(columns.map((c) => [c.name, c]));
  const query: ListQuery = { filters: [], search: "", searchColumns: searchableColumns(columns) };
  const params: ListParams = {};
  const ignored: string[] = [];

  const { sort, dir, q, ...rest } = pickListParams(source);
  if (sort !== undefined) {
    const column = byName.get(sort);
    if (column) {
      query.sort = { column, isDescending: dir === "desc" };
      params.sort = sort;
      if (dir === "desc") params.dir = dir;
    } else {
      ignored.push(`sort=${sort} (unknown column)`);
    }
  }
  if (q) {
    if (query.searchColumns.length === 0) {
      ignored.push(`q=${q} (no text column)`);
    } else if (q.includes("\0")) {
      ignored.push("q (contains a NUL character)");
    } else {
      params.q = query.search = q;
    }
  }
  for (const [key, value] of Object.entries(rest)) {
    const dot = key.lastIndexOf(".");
    const column = byName.get(key.slice("where.".length, dot));
    const op = key.slice(dot + 1);
    if (!column || !Object.hasOwn(FILTER_OPS, op)) {
      ignored.push(`${key} (unknown column or condition)`);
    } else if (query.filters.length === MAX_FILTERS) {
      ignored.push(`${key} (more than ${MAX_FILTERS} filters)`);
    } else {
      query.filters.push({ column, op: op as FilterOp, value });
      params[key] = value;
    }
  }
  return { query, params, ignored };
}

/** WHERE clause of a list, empty when it shows every row. */
export function listWhere({ filters, search, searchColumns }: ListQuery): {
  sql: string;
  binds: CellValue[];
} {
  const conditions = filters.map(filterCondition);
  if (search && searchColumns.length > 0) {
    // One text for all columns needs one parameter, however wide the table is.
    // The separator, which `search` cannot contain, prevents a match across two
    // columns. LIKE is no option: D1
    // limits its patterns to 50 bytes.
    const text = concat(
      searchColumns.map((c) => `coalesce(${quoteIdentifier(c.name)}, '') || char(0)`),
    );
    conditions.push({ sql: `instr(lower(${text}), lower(?)) > 0`, binds: [search] });
  }
  if (conditions.length === 0) return { sql: "", binds: [] };
  return {
    sql: ` WHERE ${conditions.map((c) => c.sql).join(" AND ")}`,
    binds: conditions.flatMap((c) => c.binds),
  };
}

function filterCondition({ column, op, value }: ColumnFilter): {
  sql: string;
  binds: CellValue[];
} {
  const name = quoteIdentifier(column.name);
  if (op === "null") return { sql: `${name} IS NULL`, binds: [] };
  if (op === "notnull") return { sql: `${name} IS NOT NULL`, binds: [] };
  if (op === "contains") {
    return { sql: `instr(lower(${name}), lower(?)) > 0`, binds: [value] };
  }

  const comparison = `${name} ${FILTER_OPS[op].sql}`;
  // Without a declared type, SQLite does not convert the value: 5 = '5' is false.
  // The same goes for ANY in a STRICT table.
  const isUntyped = column.affinity === "blob" || /^any$/i.test(column.rawType);
  if (isUntyped && isDecimal(value)) {
    return {
      sql: `${comparison} CASE typeof(${name}) WHEN 'text' THEN ? ELSE CAST(? AS NUMERIC) END`,
      binds: [value, value.trim()],
    };
  }
  // `castValue` turns an empty value into NULL, which has its own operators.
  return { sql: `${comparison} ?`, binds: [value === "" ? "" : castValue(value, column)] };
}
