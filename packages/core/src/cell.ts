/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import type { CellValue, Column } from "./types";

/** The shapes in which drivers return a BLOB. D1 uses a plain array of bytes. */
type BlobValue = ArrayBuffer | ArrayBufferView | number[];

/** Whether a stored value is a BLOB. The declared column type does not tell:
 *  any SQLite column can hold one, and a typeless column often holds text. */
export function isBlob(value: unknown): value is BlobValue {
  return (
    Array.isArray(value) ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value)
  );
}

/** Short text that stands in for the bytes, e.g. "BLOB · 5 bytes". */
export function describeBlob(value: BlobValue): string {
  const size = Array.isArray(value) ? value.length : value.byteLength;
  return `BLOB \u00B7 ${size} ${size === 1 ? "byte" : "bytes"}`;
}

/** What an edit form records of a stored value, to notice later changes. The
 *  JSON type tells 1 from '1'. A bigint has no exact JSON number, so it is text. */
export type OriginalValue = string | number | null;

export function toOriginal(value: CellValue): OriginalValue {
  if (value === null || Number.isFinite(value)) return value as number | null;
  return String(value);
}

// Not `\s`: SQLite skips ASCII whitespace only, so a text that starts with
// another space is no number to it.
const DECIMAL = /^[\t-\r ]*[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?[\t-\r ]*$/i;

/** Whether SQLite reads the text as a plain decimal number. */
export function isDecimal(value: string): boolean {
  return DECIMAL.test(value);
}

/** Cast a form string to the value to bind for `column`. Text that is not a
 *  plain decimal number stays text, as it does in SQLite. Outside REAL columns,
 *  an integer beyond the safe range also stays text: column affinity converts it
 *  without loss, and D1 cannot bind a bigint. */
export function castValue(value: string, column: Column): CellValue {
  if (value === "" && column.nullable) return null;
  const isNumeric =
    column.affinity === "integer" ||
    column.affinity === "real" ||
    column.affinity === "numeric";
  if (!isNumeric || !isDecimal(value)) return value;

  const n = Number(value);
  const isExact =
    column.affinity === "real" || !Number.isInteger(n) || Number.isSafeInteger(n);
  return Number.isFinite(n) && isExact ? n : value;
}
