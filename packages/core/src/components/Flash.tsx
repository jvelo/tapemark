/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { isBlob } from "../cell";
import { ConflictError } from "../errors";
import { conflictingColumns, type RowEdit } from "../row-edit";
import type { CellValue } from "../types";

interface FlashProps {
  type?: string;
  message?: string;
}

const VARIANTS: Record<string, { cls: string; prefix: string }> = {
  error: { cls: "tm-flash tm-flash-error", prefix: "✗ " },
  warning: { cls: "tm-flash tm-flash-warning", prefix: "⚠ " },
  success: { cls: "tm-flash tm-flash-success", prefix: "→ " },
};

export function Flash({ type, message }: FlashProps) {
  if (!message) return null;
  // `type` comes from the query string, so ignore inherited keys such as "constructor".
  const variant = type && Object.hasOwn(VARIANTS, type) ? type : "success";
  const { cls, prefix } = VARIANTS[variant];
  return (
    <div class={cls} id="tm-flash">
      {prefix}
      {message}
    </div>
  );
}

/** Explains why `edit` was not saved over `row`, the row as it is now. */
export function ConflictFlash({
  edit,
  row,
}: {
  edit: RowEdit;
  row: Record<string, CellValue>;
}) {
  const conflicts = conflictingColumns(row, edit);
  const canOverwrite = conflicts.every((name) => !isBlob(row[name]));
  const { message } = new ConflictError(conflicts);
  return (
    <Flash
      type="error"
      message={`${message}. Your input is kept below${canOverwrite ? ", save again to overwrite" : ""}.`}
    />
  );
}
