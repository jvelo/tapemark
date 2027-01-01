/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import type { Database } from "./types";

export const SAVED_QUERIES_TABLE = "_tapemark_saved_queries";

export interface SavedQuery {
  id: string;
  name: string;
  description: string;
  sql: string;
}

export async function listSavedQueries(db: Database): Promise<SavedQuery[]> {
  try {
    return await db
      .prepare(`SELECT * FROM ${SAVED_QUERIES_TABLE} ORDER BY name COLLATE NOCASE, id`)
      .all<SavedQuery>();
  } catch (err) {
    // Readonly mode does not create the table.
    if (/no such table/.test(String(err))) return [];
    throw err;
  }
}
