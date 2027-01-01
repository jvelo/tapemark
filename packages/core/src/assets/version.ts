/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { themes } from "../themes";
import { loadAsset } from "./load";

/** 32-bit FNV-1a. Synchronous, unlike the hashes of Web Crypto. */
function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

const FILES = [
  "tapemark.css",
  "tapemark.js",
  "fonts-depart.css",
  "fonts-hubot.css",
  "fonts-plex.css",
];

/** Changes with the bundled styles, fonts and script. Browsers cache them for a
 *  day, so their URLs carry it. It does not depend on the selected theme. */
export const ASSET_VERSION = fingerprint(FILES.map(loadAsset).join("") + JSON.stringify(themes));
