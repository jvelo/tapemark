/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { createServer } from "node:http";
import { resolve, basename } from "node:path";
import { parseArgs } from "node:util";
import { existsSync, globSync  } from "node:fs";
import { defineCommand } from "citty";
import BetterSqlite3 from "better-sqlite3";
import { createSqliteAdapter } from "@jvelo/tapemark-better-sqlite3";
import { createTapemark, isCrossOrigin, isCrossOriginWrite, renderDatabaseListPage } from "@jvelo/tapemark";
import { isLoopbackAddress, isLoopbackHost, urlHost } from "./host";
import { parseFormBody, sendResponse } from "./http";
import type { ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ConstraintMode, TapemarkCore, ThemeName } from "@jvelo/tapemark";

interface DbEntry {
  name: string;
  path: string;
  core: TapemarkCore;
}

const DEFAULTS = { port: "3333", host: "127.0.0.1", theme: "hubot", constraints: "enforce" };

export const serveCommand = defineCommand({
  meta: {
    name: "serve",
    description: "Open SQLite files and serve the admin UI",
  },
  args: {
    port: {
      type: "string",
      description: "Port to listen on",
      default: DEFAULTS.port,
    },
    host: {
      type: "string",
      description: "Address to listen on (there is no authentication)",
      default: DEFAULTS.host,
    },
    readonly: {
      type: "boolean",
      description: "Read-only mode (no writes, no deletes)",
      default: false,
    },
    theme: {
      type: "string",
      description: "Theme (hubot, plex, or depart)",
      default: DEFAULTS.theme,
    },
    constraints: {
      type: "string",
      description: "Constraint mode (enforce or relaxed)",
      default: DEFAULTS.constraints,
    },
    files: {
      type: "positional",
      description: "SQLite file paths (supports globs)",
      required: false,
    },
  },
  async run({ args, rawArgs }) {
    // Not citty's values: it turns a numeric file name after a boolean flag into
    // a number (0001 becomes 1), and reads the file in `--host= a.db` as the host.
    const { values, positionals } = parseArgs({
      args: rawArgs,
      strict: false,
      options: {
        port: { type: "string", default: DEFAULTS.port },
        host: { type: "string", default: DEFAULTS.host },
        theme: { type: "string", default: DEFAULTS.theme },
        constraints: { type: "string", default: DEFAULTS.constraints },
      },
    });
    const port = Number(values.port);
    if (!/^\d+$/.test(String(values.port)) || port > 65535) {
      console.error(`Invalid port: "${values.port}". Use a number from 0 to 65535.`);
      process.exit(1);
    }
    // An empty host would make Node listen on every interface.
    const host = typeof values.host === "string" ? values.host.replace(/^\[(.*)\]$/, "$1") : "";
    if (!host) {
      console.error("Invalid host: --host needs an address, such as 127.0.0.1.");
      process.exit(1);
    }
    // Set from the bound address, because a host name can resolve to loopback.
    let isLoopback = false;
    const readonly = args.readonly;
    const theme: ThemeName =
      values.theme === "depart" ? "depart" : values.theme === "plex" ? "plex" : "hubot";
    const constraints: ConstraintMode = values.constraints === "relaxed" ? "relaxed" : "enforce";

    // Resolve file paths (expand globs)
    const filePaths = resolveFilePaths(positionals);

    if (filePaths.length === 0) {
      console.log("No database files specified. Use: tapemark serve <file.db> [file2.db ...]");
      process.exit(1);
    }

    // Open databases. The assets path cannot double as a database name.
    const usedNames = new Set(["_tapemark"]);
    const databases: DbEntry[] = filePaths.map((filePath) => {
      const absPath = resolve(filePath);
      if (!existsSync(absPath)) {
        console.error(`File not found: ${absPath}`);
        process.exit(1);
      }

      const name = uniqueName(
        basename(absPath, ".db")
          .replace(/\.sqlite3?$/, "")
          .replace(/[^a-zA-Z0-9_-]/g, "_"),
        usedNames,
      );
      usedNames.add(name);

      const raw = new BetterSqlite3(absPath, {
        readonly: readonly,
      });
      const db = createSqliteAdapter(raw);

      const prefix = filePaths.length > 1 ? `/${name}` : "";
      const core = createTapemark({
        db,
        prefix,
        // Passing name explicitly would suppress the default symbol
        // (the "rebranded" heuristic), so re-assert it in multi-DB mode.
        ...(filePaths.length > 1 ? { name, symbol: "🎞️" as const } : {}),
        readonly,
        sqlConsole: true,
        theme,
        constraints,
      });

      return { name, path: absPath, core };
    });

    const isMultiDb = databases.length > 1;

    // HTTP server
    const server = createServer(async (req, res) => {
      try {
        // A framed page sends same-origin requests, which the origin check allows.
        res.setHeader("content-security-policy", "frame-ancestors 'none'");
        // A page can point its own domain at 127.0.0.1 (DNS rebinding) and so
        // become same-origin with this server. Its Host header still gives it away.
        if (isLoopback && !isLoopbackHost(req.headers.host)) {
          sendForbidden(res, "unexpected Host header");
          return;
        }
        const requestOrigin = {
          method: req.method || "GET",
          host: req.headers.host,
          origin: req.headers.origin ?? req.headers.referer,
          secFetchSite: req.headers["sec-fetch-site"] as string | undefined,
        };
        if (isCrossOriginWrite(requestOrigin)) {
          sendForbidden(res, "cross-origin request");
          return;
        }

        const url = new URL(req.url || "/", `http://localhost:${port}`);
        const path = url.pathname;
        const query: Record<string, string> = {};
        url.searchParams.forEach((v, k) => {
          query[k] = v;
        });

        // Parse body for POST
        let body: Record<string, string | string[]> | undefined;
        if (req.method === "POST") {
          body = await parseFormBody(req);
        }

        const dispatch = (core: TapemarkCore, corePath: string) =>
          core.handle({
            method: req.method || "GET",
            path: corePath,
            params: {},
            query,
            body,
            crossOrigin: isCrossOrigin(requestOrigin),
          });

        if (isMultiDb) {
          // Multi-DB: route by first path segment
          if (path === "/") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(
              renderDatabaseListPage(
                databases.map((db) => ({ name: db.name, path: db.path })),
              ),
            );
            return;
          }

          // All cores serve identical assets, so any one works.
          if (path.startsWith("/_tapemark/")) {
            sendResponse(res, await dispatch(databases[0].core, path));
            return;
          }

          const dbEntry = databases.find((db) =>
            path === `/${db.name}` || path.startsWith(`/${db.name}/`),
          );

          if (!dbEntry) {
            res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
            res.end("<h1>Not Found</h1>");
            return;
          }

          // Strip the DB prefix from path for the core router
          const corePath =
            path.slice(`/${dbEntry.name}`.length) || "/";

          sendResponse(res, await dispatch(dbEntry.core, corePath));
        } else {
          // Single DB
          sendResponse(res, await dispatch(databases[0].core, path));
        }
      } catch (err) {
        console.error(err);
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("Internal Server Error");
      }
    });

    server.on("error", (err) => {
      console.error(`Cannot serve on ${urlHost(host)}:${port}: ${err.message}`);
      process.exit(1);
    });

    server.listen(port, host, () => {
      const bound = server.address() as AddressInfo;
      isLoopback = isLoopbackAddress(bound.address);
      if (isMultiDb) {
        console.log(`tapemark serving ${databases.length} databases:`);
        for (const db of databases) {
          console.log(`  ${db.name} → ${db.path}`);
        }
      } else {
        console.log(`tapemark serving ${databases[0].path}`);
      }
      // A wildcard address is not a destination, so show one that is.
      // The Host check rejects other names for loopback, so show the address then.
      const shownHost =
        host === "0.0.0.0" || host === "::" ? "localhost"
        : isLoopback && !isLoopbackHost(urlHost(host)) ? urlHost(bound.address)
        : urlHost(host);
      console.log(`http://${shownHost}:${bound.port}`);
      if (!isLoopback) {
        console.warn(
          `Warning: no authentication. Anyone who can reach ${urlHost(host)} can ${readonly ? "read" : "read and edit"} this data.`,
        );
      }
    });
  },
});

/** Append the first free number, from 2, to a name that is taken. */
function uniqueName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name;
  let n = 2;
  while (taken.has(`${name}-${n}`)) n++;
  return `${name}-${n}`;
}

function sendForbidden(res: ServerResponse, reason: string): void {
  res.writeHead(403, { "content-type": "text/plain" });
  res.end(`Forbidden: ${reason}`);
}

function resolveFilePaths(rawPaths: string[]): string[] {
  const result: string[] = [];
  for (const p of rawPaths) {
    if (p.includes("*")) {
      // Glob expansion
      try {
        const matches = globSync(p);
        result.push(...matches.filter((m) => m.endsWith(".db") || m.endsWith(".sqlite") || m.endsWith(".sqlite3")));
      } catch {
        result.push(p);
      }
    } else {
      result.push(p);
    }
  }
  return result;
}
