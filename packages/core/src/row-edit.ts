/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { isBlob, toFormValue } from "./cell";
import { ValidationError } from "./errors";
import type { CellValue, Column, TapemarkRequest } from "./types";

/** Form value of each editable column when the form was rendered. */
export type OriginalValues = Record<string, string | null>;

/** A submitted row form. */
export interface RowEdit {
  /** Submitted columns, minus those the user left unchanged. */
  data: Record<string, string>;
  /** Absent when the body does not come from a rendered form. */
  originals?: OriginalValues;
}

/** Name of the hidden input that carries the original values. It gains leading
 *  underscores until no column has the same name. */
export function originalsFieldName(columns: Column[]): string {
  let name = "_original";
  while (columns.some((column) => column.name === name)) name = `_${name}`;
  return name;
}

/** Encode the original values of `columns` for the hidden input. JSON escapes
 *  newlines, so the browser cannot rewrite them. BLOBs are not editable. */
export function encodeOriginals(
  columns: Column[],
  row: Record<string, CellValue>,
): string {
  const editable = columns.filter((column) => !isBlob(row[column.name]));
  return JSON.stringify(
    Object.fromEntries(
      editable.map((column) => [column.name, toFormValue(row[column.name])]),
    ),
  );
}

export function readRowEdit(
  body: TapemarkRequest["body"],
  columns: Column[],
): RowEdit {
  const supplied = columns
    .filter((column) => body && Object.hasOwn(body, column.name))
    .map((column) => [column.name, String(body![column.name])] as const);

  const encoded = body?.[originalsFieldName(columns)];
  if (encoded === undefined) return { data: Object.fromEntries(supplied) };

  const originals = parseOriginals(encoded);
  const changed = supplied.flatMap(([name, submitted]) => {
    if (!Object.hasOwn(originals, name)) return [[name, submitted]];
    const original = originals[name] ?? "";
    if (browserText(submitted) === browserText(original)) return [];
    return [[name, usesCrlf(original) ? submitted : browserText(submitted)]];
  });
  return { data: Object.fromEntries(changed), originals };
}

/** Edited columns of `row` that hold neither their original nor the submitted
 *  value, because someone else changed them. */
export function conflictingColumns(
  row: Record<string, CellValue>,
  { data, originals = {} }: RowEdit,
): string[] {
  return Object.keys(data).filter((name) => {
    if (!Object.hasOwn(originals, name) || !Object.hasOwn(row, name)) return false;
    const stored = toFormValue(row[name]);
    return (
      isBlob(row[name]) ||
      (stored !== originals[name] && (stored ?? "") !== data[name])
    );
  });
}

function parseOriginals(encoded: string | string[]): OriginalValues {
  try {
    const parsed: unknown = JSON.parse(String(encoded));
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as OriginalValues;
    }
  } catch {
    // Reported below.
  }
  throw new ValidationError("The form's original values are unreadable");
}

/** Text as it comes back from a browser field, with LF newlines. Browsers
 *  submit every newline as CRLF and parse NUL as U+FFFD. */
function browserText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replaceAll("\0", "\uFFFD");
}

/** Whether every newline in `text` is a CRLF. */
function usesCrlf(text: string): boolean {
  return text.includes("\r\n") && !/(?<!\r)\n/.test(text);
}
