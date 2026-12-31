/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import type { TapemarkResponse } from "../types";

export const NOTHING_TO_SAVE = "no changes to save, the row is up to date";
export const ALREADY_DELETED = "nothing deleted, the row no longer exists";

export function redirect(url: string, status = 302): TapemarkResponse {
  return { status, headers: { location: url }, redirect: url };
}

/** Redirect to `path`, which may carry a query, with a flash type and message
 *  appended as query params. */
export function flashRedirect(
  path: string,
  flash: string,
  message: string,
): TapemarkResponse {
  const separator = path.includes("?") ? "&" : "?";
  return redirect(`${path}${separator}flash=${flash}&msg=${encodeURIComponent(message)}`);
}

export function htmlResponse(html: string, status = 200): TapemarkResponse {
  return {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
    html,
  };
}

export function json(data: unknown, status = 200): TapemarkResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    // A JSON number would lose digits in the browser, so a bigint is a string.
    html: JSON.stringify(data, (_key, value) =>
      typeof value === "bigint" ? String(value) : value,
    ),
  };
}
