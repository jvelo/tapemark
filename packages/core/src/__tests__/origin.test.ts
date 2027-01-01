/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { describe, it, expect } from "vitest";
import { isCrossOrigin, isCrossOriginWrite } from "../origin";

function isRejected(headers: { host?: string; origin?: string; secFetchSite?: string }, method = "POST") {
  return isCrossOriginWrite({
    method,
    host: headers.host ?? "admin.test",
    origin: headers.origin,
    secFetchSite: headers.secFetchSite,
  });
}

describe("isCrossOriginWrite", () => {
  it("never rejects safe methods", () => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(isRejected({ secFetchSite: "cross-site", origin: "https://evil.test" }, method)).toBe(false);
    }
  });

  it("covers every other method", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(isRejected({ secFetchSite: "cross-site" }, method)).toBe(true);
    }
  });

  it.each([
    ["same-origin", false],
    ["none", false],
    ["same-site", true],
    ["cross-site", true],
    ["", true],
    ["same-origin, cross-site", true],
  ])("Sec-Fetch-Site %j is rejected: %s", (secFetchSite, rejected) => {
    expect(isRejected({ secFetchSite })).toBe(rejected);
  });

  it("trusts Sec-Fetch-Site over a host that a proxy rewrote", () => {
    expect(isRejected({ secFetchSite: "same-origin", origin: "https://public.test" })).toBe(false);
    expect(isRejected({ secFetchSite: "cross-site", origin: "https://admin.test" })).toBe(true);
  });

  it.each([
    ["https://admin.test", "admin.test", false],
    ["https://admin.test", "ADMIN.test:443", false],
    ["http://localhost:3333", "localhost:3333", false],
    ["http://[::1]:3333", "[::1]:3333", false],
    ["https://evil.test", "admin.test", true],
    ["https://admin.test.evil.test", "admin.test", true],
    ["http://localhost:4444", "localhost:3333", true],
    ["null", "admin.test", true],
    ["", "admin.test", true],
  ])("Origin %j to host %j is rejected: %s", (origin, host, rejected) => {
    expect(isRejected({ origin, host })).toBe(rejected);
  });

  it.each([
    ["http://admin.test", true, true],
    ["https://admin.test", true, false],
    ["https://admin.test", undefined, false],
    ["http://admin.test", undefined, false],
  ])("Origin %j with secure=%s is rejected: %s", (origin, secure, rejected) => {
    expect(isCrossOriginWrite({
      method: "POST", host: "admin.test", origin, secFetchSite: undefined, secure,
    })).toBe(rejected);
  });

  it("rejects an Origin when the host is unknown", () => {
    expect(isCrossOriginWrite({
      method: "POST", host: undefined, origin: "https://admin.test", secFetchSite: undefined,
    })).toBe(true);
  });

  it("allows a client that sends neither header", () => {
    expect(isRejected({})).toBe(false);
  });
});

describe("isCrossOrigin", () => {
  it.each([
    [{ secFetchSite: "cross-site" }, true],
    [{ secFetchSite: "none" }, false],
    [{ origin: "http://evil.test/page?q=1" }, true],
    [{ origin: "http://admin.test/users" }, false],
    [{}, false],
  ])("tells for a GET with %j: %s", (headers, expected) => {
    expect(isCrossOrigin({
      method: "GET", host: "admin.test", origin: undefined, secFetchSite: undefined, ...headers,
    })).toBe(expected);
  });
});
