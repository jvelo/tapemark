/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import type { Database } from "./types";

/** Quote a table or column name for SQL. Any name is safe once quoted. */
export function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Fold ASCII letters only, which is how SQLite compares identifiers. */
export function foldName(name: string): string {
  return name.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Join SQL expressions with `||` as a balanced tree. A plain chain nests one
 *  level per column, and D1 limits the depth to 100. */
export function concat(parts: string[]): string {
  if (parts.length === 1) return parts[0];
  const middle = parts.length >> 1;
  return `(${concat(parts.slice(0, middle))} || ${concat(parts.slice(middle))})`;
}

/** Rows after which a count stops. */
export const ROW_COUNT_CAP = 10_000;

export interface RowCount {
  total: number;
  /** Whether counting stopped at {@link ROW_COUNT_CAP}, so that there are more
   *  rows than `total`. */
  isTotalCapped: boolean;
}

/** Count the rows of `source`, a quoted table name with an optional WHERE
 *  clause. Stops at {@link ROW_COUNT_CAP} so that a large table stays cheap. */
export async function countRows(
  db: Database,
  source: string,
  binds: unknown[] = [],
): Promise<RowCount> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM ${source} LIMIT ${ROW_COUNT_CAP + 1})`)
    .bind(...binds)
    .first<{ cnt: number }>();
  const count = row?.cnt ?? 0;
  return { total: Math.min(count, ROW_COUNT_CAP), isTotalCapped: count > ROW_COUNT_CAP };
}

export interface Page<T> extends RowCount {
  rows: T[];
  hasNextPage: boolean;
}

/** Read one page of `SELECT columns FROM source ORDER BY orderBy`. Fetches one
 *  extra row to learn whether another page follows, and counts only when the
 *  page itself does not reveal the total. */
export async function readPage<T>(
  db: Database,
  { columns, source, binds = [], orderBy, limit, offset }: {
    columns: string;
    source: string;
    binds?: unknown[];
    orderBy?: string;
    limit: number;
    offset: number;
  },
): Promise<Page<T>> {
  const order = orderBy ? ` ORDER BY ${orderBy}` : "";
  const found = await db
    .prepare(`SELECT ${columns} FROM ${source}${order} LIMIT ? OFFSET ?`)
    .bind(...binds, limit + 1, offset)
    .all<T>();
  const rows = found.slice(0, limit);
  const hasNextPage = found.length > limit;

  const isLastPage = !hasNextPage && (rows.length > 0 || offset === 0);
  const count = isLastPage
    ? { total: offset + rows.length, isTotalCapped: false }
    : await countRows(db, source, binds);
  return { rows, hasNextPage, ...count };
}

/** Text for a row count, such as "1,234" or "10,000+". */
export function formatRowCount({ total, isTotalCapped }: RowCount): string {
  return `${total.toLocaleString("en-US")}${isTotalCapped ? "+" : ""}`;
}
