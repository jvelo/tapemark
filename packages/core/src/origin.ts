/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

/** The parts of an HTTP request that tell where it comes from. Pass header
 *  values as received; `null` and `undefined` both mean absent. */
export interface RequestOrigin {
  method: string;
  /** Host, with any port, that the client addressed. */
  host: string | null | undefined;
  /** `Origin` header. Browsers omit it on a GET, so fall back to `Referer`. */
  origin: string | null | undefined;
  /** `Sec-Fetch-Site` header. */
  secFetchSite: string | null | undefined;
  /** Set to true when the request is known to use HTTPS. An `http:` origin then
   *  never matches. Leave it unset when a proxy may terminate TLS upstream. */
  secure?: boolean;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * True when a page on another origin sent a request that can change state.
 * Reject such requests with a 403 before reading their body.
 *
 * Browsers set `Sec-Fetch-Site` themselves, so it wins when present and stays
 * correct behind a proxy that rewrites `Host`. Browsers omit it over plain
 * HTTP to a non-loopback host, where `Origin` must match `host` instead. A
 * request with neither header does not come from a browser page and passes.
 */
export function isCrossOriginWrite(req: RequestOrigin): boolean {
  return !SAFE_METHODS.has(req.method) && isCrossOrigin(req);
}

/** True when a page on another origin sent the request, whatever its method. */
export function isCrossOrigin(req: RequestOrigin): boolean {
  if (req.secFetchSite != null) {
    return req.secFetchSite !== "same-origin" && req.secFetchSite !== "none";
  }
  if (req.origin == null) return false;
  try {
    const origin = new URL(req.origin);
    if (req.secure && origin.protocol !== "https:") return true;
    // Parse both sides so that case and default ports compare equal.
    return origin.host !== new URL(`${origin.protocol}//${req.host}`).host;
  } catch {
    return true;
  }
}
