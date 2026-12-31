/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import type { TableOptions } from "./types";

/** Folds ASCII letters only, which is how SQLite compares identifiers. */
function foldName(name: string): string {
  return name.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Options by table name. Names match case-insensitively, as in SQLite, so a
 *  different spelling cannot bypass `hidden` or `readonly`. */
export class TableOptionsMap extends Map<string, TableOptions> {
  constructor(tables: Record<string, TableOptions> = {}) {
    super();
    for (const [name, options] of Object.entries(tables)) {
      if (this.has(name)) {
        throw new Error(`Duplicate options for table "${name}": names are case-insensitive`);
      }
      this.set(name, options);
    }
  }

  override get(name: string): TableOptions | undefined {
    return super.get(foldName(name));
  }

  override has(name: string): boolean {
    return super.has(foldName(name));
  }

  override set(name: string, options: TableOptions): this {
    return super.set(foldName(name), options);
  }

  override delete(name: string): boolean {
    return super.delete(foldName(name));
  }
}
