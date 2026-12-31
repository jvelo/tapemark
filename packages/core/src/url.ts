/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

/** Link to a table's page. Append a route such as `/new` to reach the others. */
export function tableUrl(prefix: string, table: string): string {
  return `${prefix}/${encodeURIComponent(table)}`;
}

/** Link to the SQL console, or to a saved query in it. */
export function sqlConsoleUrl(prefix: string, queryId?: number): string {
  return `${prefix}/_tapemark/sql${queryId === undefined ? "" : `/${queryId}`}`;
}

/** Id of the form control that edits a column. An id cannot contain spaces. */
export function fieldId(column: string): string {
  return `f-${encodeURIComponent(column)}`;
}
