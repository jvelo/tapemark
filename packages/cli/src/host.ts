/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { isIPv6 } from "node:net";

/** Formats an address as the host part of a URL. */
export function urlHost(address: string): string {
  return isIPv6(address) ? `[${address}]` : address;
}

/** True for a bound address on the loopback interface, including an IPv4
 *  address mapped into IPv6. */
export function isLoopbackAddress(address: string): boolean {
  return address === "::1" || /^(::ffff:)?127\.\d+\.\d+\.\d+$/i.test(address);
}

/** True when `host`, with or without a port, names this machine's loopback
 *  interface. IPv6 addresses need brackets, as in a URL or a `Host` header. */
export function isLoopbackHost(host: string | undefined): boolean {
  try {
    const { hostname } = new URL(`http://${host}`);
    return /^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|\[::1\]|\[::ffff:7f[\da-f]{2}:[\da-f]+\])$/.test(hostname);
  } catch {
    return false;
  }
}
