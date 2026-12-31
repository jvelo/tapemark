/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import type { ConflictError } from "../errors";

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

/** Explains an edit that was rejected because the row changed. */
export function ConflictFlash({ conflict }: { conflict: ConflictError }) {
  return (
    <Flash
      type="error"
      message={`${conflict.message}. Your input is kept below, save again to overwrite.`}
    />
  );
}
