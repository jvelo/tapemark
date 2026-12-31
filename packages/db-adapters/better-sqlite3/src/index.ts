/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import type BetterSqlite3 from "better-sqlite3";
import type { Database, PreparedStatement } from "@jvelo/tapemark";

/**
 * Wraps a better-sqlite3 database instance to match tapemark's async
 * Database interface. better-sqlite3 is synchronous; this adapter
 * wraps each call in a resolved Promise.
 *
 * Integers read as `number` when that is exact and as `bigint` otherwise.
 */
export function createSqliteAdapter(raw: BetterSqlite3.Database): Database {
  return {
    prepare(query: string): PreparedStatement {
      // Set per statement so the host's connection keeps its own setting.
      const stmt = raw.prepare(query).safeIntegers(true);
      let boundValues: unknown[] = [];

      const wrapped: PreparedStatement = {
        bind(...values: unknown[]) {
          boundValues = values;
          return wrapped;
        },
        async all<T>() {
          const results = (
            boundValues.length > 0
              ? stmt.all(...boundValues)
              : stmt.all()
          ) as Record<string, unknown>[];
          return results.map(narrowIntegers) as T[];
        },
        async first<T>() {
          const row = (
            boundValues.length > 0
              ? stmt.get(...boundValues)
              : stmt.get()
          ) as Record<string, unknown> | undefined;
          return row ? (narrowIntegers(row) as T) : null;
        },
        async run() {
          if (boundValues.length > 0) {
            stmt.run(...boundValues);
          } else {
            stmt.run();
          }
        },
      };

      return wrapped;
    },
  };
}

/** Turn every bigint that a number holds exactly into a number, in place. */
function narrowIntegers(row: Record<string, unknown>): Record<string, unknown> {
  for (const [column, value] of Object.entries(row)) {
    if (typeof value !== "bigint") continue;
    const narrowed = Number(value);
    if (Number.isSafeInteger(narrowed)) row[column] = narrowed;
  }
  return row;
}
