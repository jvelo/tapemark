/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { quoteIdentifier, readPage } from "../sql";
import { json } from "./response";
import type { Table, TapemarkContext, TapemarkRequest, TapemarkResponse } from "../types";

const LABEL_CANDIDATES = [
  "name", "title", "label", "displayname", "username",
  "email", "subject", "slug", "filename", "url", "code",
  "description",
];
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

interface LookupRow {
  value: unknown;
  label?: unknown;
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/_/g, "");
}

/** Map rows to lookup results, defaulting the label to the value when absent. */
function toResults(rows: LookupRow[]): { value: unknown; label: string }[] {
  return rows.map((row) => ({
    value: row.value,
    label: row.label !== undefined ? String(row.label) : String(row.value),
  }));
}

export function pickLabelColumn(table: Table): string | null {
  const pkSet = new Set(table.primaryKey);
  const textColumns = table.columns.filter(
    (c) => c.affinity === "text" && !pkSet.has(c.name),
  );

  for (const candidate of LABEL_CANDIDATES) {
    const match = textColumns.find((c) => normalize(c.name) === candidate);
    if (match) return match.name;
  }

  return textColumns[0]?.name ?? null;
}

export async function lookupRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  const q = req.query.q ?? "";
  const valueFilter = req.query.value;
  const limitParam = parseInt(req.query.limit ?? String(DEFAULT_LIMIT), 10);
  const limit = Math.min(Math.max(1, limitParam), MAX_LIMIT);
  const offsetParam = parseInt(req.query.offset ?? "0", 10);
  const offset = Math.max(0, offsetParam);
  const labelColumnOverride = req.query.label;

  const tableInfo = await ctx.schema.getTable(decodeURIComponent(req.params.table));

  if (tableInfo.primaryKey.length === 0) {
    return json({ error: "table has no primary key" }, 400);
  }

  if (labelColumnOverride !== undefined) {
    await ctx.schema.assertColumn(tableInfo.name, labelColumnOverride);
  }

  const labelColumn = labelColumnOverride ?? pickLabelColumn(tableInfo);
  const valueColumn = tableInfo.primaryKey[0];
  const source = quoteIdentifier(tableInfo.name);

  const selectCols = [`${quoteIdentifier(valueColumn)} AS value`];
  if (labelColumn && labelColumn !== valueColumn) {
    selectCols.push(`${quoteIdentifier(labelColumn)} AS label`);
  }
  const columns = selectCols.join(", ");

  // Direct value lookup — returns a single result by PK
  if (valueFilter) {
    const sql = `SELECT ${columns} FROM ${source} WHERE ${quoteIdentifier(valueColumn)} = ?`;
    const rows = await ctx.db.prepare(sql).bind(valueFilter).all<LookupRow>();
    const results = toResults(rows);
    return json({ results, total: results.length, isTotalCapped: false, hasNextPage: false });
  }

  // Search query
  let whereSql = "";
  let whereBinds: unknown[] = [];

  if (q && labelColumn) {
    whereSql = ` WHERE ${quoteIdentifier(labelColumn)} LIKE ?`;
    whereBinds = [`%${q}%`];
  } else if (q) {
    whereSql = ` WHERE CAST(${quoteIdentifier(valueColumn)} AS TEXT) LIKE ?`;
    whereBinds = [`%${q}%`];
  }

  const { rows, ...page } = await readPage<LookupRow>(ctx.db, {
    columns,
    source: source + whereSql,
    binds: whereBinds,
    limit,
    offset,
  });
  return json({ results: toResults(rows), ...page });
}
