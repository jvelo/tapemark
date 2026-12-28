/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import type { TapemarkResponse } from "../types";

export function redirect(url: string, status = 302): TapemarkResponse {
  return { status, headers: { location: url }, redirect: url };
}

/** Redirect to `path` with a flash type and message appended as query params. */
export function flashRedirect(
  path: string,
  flash: string,
  message: string,
): TapemarkResponse {
  return redirect(`${path}?flash=${flash}&msg=${encodeURIComponent(message)}`);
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
    html: JSON.stringify(data),
  };
}
