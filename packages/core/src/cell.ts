/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import type { CellValue } from "./types";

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
