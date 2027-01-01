/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { Hono } from "hono";
import {
  createTapemark,
  isCrossOrigin,
  isCrossOriginWrite,
  type Database,
  type ExecutionContextLike,
  type TapemarkBaseOptions,
  type TapemarkRequest,
} from "@jvelo/tapemark";
import type { Context } from "hono";

/** Default env shape — opaque record. Override via the type parameter. */
type DefaultEnv = Record<string, unknown>;

/** Options for the Hono adapter. Generic over `Env` so `c.env` is typed
 *  in the `db` and `authorize` callbacks. */
export interface HonoAdminOptions<Env extends object = DefaultEnv>
  extends Omit<TapemarkBaseOptions, "authorize"> {
  /** DB accessor — gets the Hono context so you can pull from env bindings (e.g. `c.env.DB`). */
  db: Database | ((c: Context<{ Bindings: Env }>) => Database);
  /**
   * Authorization callback. Return `true` to allow, `false` for the default
   * 403, or a `Response` to override the denial (e.g. `c.redirect(...)`).
   */
  authorize?: (c: Context<{ Bindings: Env }>) => Promise<boolean | Response>;
}

/**
 * Creates a Hono sub-app that serves the tapemark panel. Rejects writes sent
 * by pages on another origin with a 403.
 *
 * Usage:
 * ```ts
 * import { tapemark } from "@jvelo/tapemark-hono";
 * import { createD1Adapter } from "@jvelo/tapemark-d1";
 *
 * type Env = { DB: D1Database };
 *
 * app.route("/admin", tapemark<Env>({
 *   db: (c) => createD1Adapter(c.env.DB), // c.env is typed as Env
 *   authorize: async (c) => checkAdmin(c),
 * }));
 * ```
 */
export function tapemark<Env extends object = DefaultEnv>(
  opts: HonoAdminOptions<Env>,
): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  const prefix = opts.prefix ?? "";

  const { db, authorize, ...coreOpts } = opts;
  const core = createTapemark(coreOpts);

  app.all("*", async (c) => {
    const url = new URL(c.req.url);
    // Runs before `authorize`: a forged request carries the user's cookies, so
    // it would pass, and the callback may have side effects.
    const requestOrigin = {
      method: c.req.method,
      host: url.host,
      origin: c.req.header("origin") ?? c.req.header("referer"),
      secFetchSite: c.req.header("sec-fetch-site"),
      secure: url.protocol === "https:",
    };
    if (isCrossOriginWrite(requestOrigin)) {
      return c.text("Forbidden: cross-origin request", 403);
    }

    const resolvedDb = typeof db === "function" ? db(c) : db;

    if (authorize) {
      const result = await authorize(c);
      if (result instanceof Response) return result;
      if (!result) return c.text("Forbidden", 403);
    }

    const tapemarkReq = await honoToTapemarkRequest(c, prefix);
    tapemarkReq.crossOrigin = isCrossOrigin(requestOrigin);
    const res = await core.handle(tapemarkReq, {
      db: resolvedDb,
      env: c.env,
      executionContext: safeExecutionContext(c),
    });

    if (res.redirect) {
      return c.redirect(res.redirect, res.status as 301 | 302 | 303 | 307 | 308);
    }

    return new Response(res.html ?? "", {
      status: res.status,
      headers: res.headers,
    });
  });

  return app;
}

/** Returns `c.executionCtx`; `undefined` when the host runtime lacks one
 *  (Node, Bun, vitest — Hono's getter throws). Catch intent: "unsupported runtime". */
function safeExecutionContext(c: Context): ExecutionContextLike | undefined {
  try {
    return c.executionCtx as ExecutionContextLike;
  } catch {
    return undefined;
  }
}

/**
 * Convert a Hono request to a TapemarkRequest.
 * Strips the mount prefix from the path so the core router sees
 * paths relative to the mount point.
 */
async function honoToTapemarkRequest(
  c: Context,
  prefix: string,
): Promise<TapemarkRequest> {
  const url = new URL(c.req.url);

  // Strip the prefix from the path to get the route-relative path
  let path = c.req.path;
  if (prefix && path.startsWith(prefix)) {
    path = path.slice(prefix.length) || "/";
  }

  // Query params
  const query: Record<string, string> = {};
  url.searchParams.forEach((value, key) => {
    query[key] = value;
  });

  // Body (for POST requests)
  let body: Record<string, string | string[]> | undefined;
  if (c.req.method === "POST") {
    try {
      const formData = await c.req.parseBody({ all: true });
      body = {};
      for (const [key, value] of Object.entries(formData)) {
        body[key] = value as string | string[];
      }
    } catch {
      // Not form data — ignore
    }
  }

  return {
    method: c.req.method,
    path,
    params: {},
    query,
    body,
  };
}
