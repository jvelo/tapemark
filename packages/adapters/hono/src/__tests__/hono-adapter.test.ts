/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";
import BetterSqlite3 from "better-sqlite3";
import { createSqliteAdapter } from "@jvelo/tapemark-better-sqlite3";
import { tapemark } from "../index";
import type { Database } from "@jvelo/tapemark";

const SCHEMA = `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT
  );
  INSERT INTO users VALUES (1, 'Alice', 'alice@example.com');
  INSERT INTO users VALUES (2, 'Bob', 'bob@example.com');
`;

describe("Hono adapter", () => {
  let db: Database;
  let app: Hono;

  beforeEach(() => {
    const raw = new BetterSqlite3(":memory:");
    raw.exec(SCHEMA);
    db = createSqliteAdapter(raw);

    app = new Hono();
    app.route(
      "/admin",
      tapemark({
        db,
        prefix: "/admin",
      }),
    );
  });

  it("serves the table list at /admin/", async () => {
    const res = await app.request("/admin/");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("users");
    expect(html).toContain("tapemark");
  });

  it("serves the rows page at /admin/:table", async () => {
    const res = await app.request("/admin/users");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Alice");
    expect(html).toContain("Bob");
  });

  it("serves row detail at /admin/:table/:pk", async () => {
    const res = await app.request("/admin/users/1");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Alice");
    expect(html).toContain("alice@example.com");
  });

  it("serves CSS at /admin/_tapemark/styles.css", async () => {
    const res = await app.request("/admin/_tapemark/styles.css");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/css");
    const css = await res.text();
    expect(css).toContain(".tm");
  });

  it("serves JS at /admin/_tapemark/admin.js", async () => {
    const res = await app.request("/admin/_tapemark/admin.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
  });

  it("handles POST create and redirects", async () => {
    const form = new FormData();
    form.append("id", "3");
    form.append("name", "Carol");
    form.append("email", "carol@example.com");

    const res = await app.request("/admin/users/new", {
      method: "POST",
      body: form,
    });

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("/admin/users/3");
  });

  it("handles POST update and redirects", async () => {
    const form = new FormData();
    form.append("name", "Alicia");
    form.append("email", "alicia@new.com");

    const res = await app.request("/admin/users/1", {
      method: "POST",
      body: form,
    });

    expect(res.status).toBe(302);

    // Verify the update
    const detail = await app.request("/admin/users/1");
    const html = await detail.text();
    expect(html).toContain("Alicia");
  });

  it("handles POST delete and redirects", async () => {
    const res = await app.request("/admin/users/2/delete", {
      method: "POST",
    });
    expect(res.status).toBe(302);

    const list = await app.request("/admin/users");
    const html = await list.text();
    expect(html).not.toContain("Bob");
  });

  it("returns 400 for malformed percent-encoding", async () => {
    expect((await app.request("/admin/%zz")).status).toBe(400);
    expect((await app.request("/admin/users/%zz")).status).toBe(400);
  });

  describe("cross-origin writes", () => {
    const deleteBob = (headers: Record<string, string>) =>
      app.request("https://site.test/admin/users/2/delete", { method: "POST", headers });

    it.each<Record<string, string>>([
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site", origin: "https://other.site.test" },
      { origin: "https://evil.test" },
      { origin: "http://site.test" },
      { origin: "null" },
    ])("rejects %o and keeps the row", async (headers) => {
      expect((await deleteBob(headers)).status).toBe(403);
      expect(await (await app.request("/admin/users")).text()).toContain("Bob");
    });

    it.each<Record<string, string>>([
      { "sec-fetch-site": "same-origin", origin: "https://site.test" },
      { "sec-fetch-site": "same-origin", origin: "https://public-name.test" },
      { origin: "https://site.test" },
    ])("accepts %o", async (headers) => {
      expect((await deleteBob(headers)).status).toBe(302);
    });

    it("accepts an https Origin when a proxy terminates TLS", async () => {
      const res = await app.request("http://site.test/admin/users/2/delete", {
        method: "POST", headers: { origin: "https://site.test" },
      });
      expect(res.status).toBe(302);
    });

    it("rejects before authorize runs", async () => {
      let calls = 0;
      const guarded = new Hono();
      guarded.route("/admin", tapemark({
        db, prefix: "/admin", authorize: async () => { calls++; return true; },
      }));

      const res = await guarded.request("/admin/users/2/delete", {
        method: "POST", headers: { "sec-fetch-site": "cross-site" },
      });

      expect(res.status).toBe(403);
      expect(calls).toBe(0);
    });

    it("still serves cross-site navigations", async () => {
      const res = await app.request("/admin/users", { headers: { "sec-fetch-site": "cross-site" } });
      expect(res.status).toBe(200);
    });
  });

  it.each([
    [{}, true],
    [{ "sec-fetch-site": "same-origin" }, true],
    [{ "sec-fetch-site": "cross-site" }, false],
    [{ referer: "http://evil.test/" }, false],
  ])("for a console link with headers %j, runs the query: %s", async (headers, runs) => {
    const sub = new Hono().route("/admin", tapemark({ db, prefix: "/admin", sqlConsole: true }));
    const res = await sub.request("/admin/_tapemark/sql?sql=SELECT+name+FROM+users", { headers });
    expect(res.status).toBe(200);
    expect((await res.text()).includes("Alice")).toBe(runs);
  });

  it("returns 403 when authorize rejects", async () => {
    const restrictedApp = new Hono();
    restrictedApp.route(
      "/admin",
      tapemark({
        db,
        prefix: "/admin",
        authorize: async () => false,
      }),
    );

    const res = await restrictedApp.request("/admin/");
    expect(res.status).toBe(403);
  });

  it("uses the Response returned by authorize as the denial", async () => {
    const redirectApp = new Hono();
    redirectApp.route(
      "/admin",
      tapemark({
        db,
        prefix: "/admin",
        authorize: async (c) => c.redirect("/login?redirect=%2Fadmin%2F"),
      }),
    );

    const res = await redirectApp.request("/admin/");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/login?redirect=%2Fadmin%2F");
  });

  it("allows access when authorize passes", async () => {
    const authApp = new Hono();
    authApp.route(
      "/admin",
      tapemark({
        db,
        prefix: "/admin",
        authorize: async () => true,
      }),
    );

    const res = await authApp.request("/admin/");
    expect(res.status).toBe(200);
  });

  it("works with db as function (D1 pattern)", async () => {
    const fnApp = new Hono();
    fnApp.route(
      "/admin",
      tapemark({
        db: () => db,
        prefix: "/admin",
      }),
    );

    const res = await fnApp.request("/admin/");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("users");
  });

  it("isolates concurrent requests with different databases", async () => {
    const rawA = new BetterSqlite3(":memory:");
    rawA.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items VALUES (1, 'from-db-a');");
    const dbA = createSqliteAdapter(rawA);

    const rawB = new BetterSqlite3(":memory:");
    rawB.exec("CREATE TABLE things (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO things VALUES (1, 'from-db-b');");
    const dbB = createSqliteAdapter(rawB);

    // Both requests go through the same tapemark() instance, but
    // should each see their own database via the per-request factory.
    let callCount = 0;
    const concurrentApp = new Hono();
    concurrentApp.route(
      "/admin",
      tapemark({
        db: () => {
          callCount++;
          return callCount % 2 === 1 ? dbA : dbB;
        },
        prefix: "/admin",
      }),
    );

    const [resA, resB] = await Promise.all([
      concurrentApp.request("/admin/"),
      concurrentApp.request("/admin/"),
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);

    const htmlA = await resA.text();
    const htmlB = await resB.text();

    // Each response should reflect its own database's tables
    const hasItems = htmlA.includes("items") || htmlB.includes("items");
    const hasThings = htmlA.includes("things") || htmlB.includes("things");
    expect(hasItems).toBe(true);
    expect(hasThings).toBe(true);
  });
});

describe("database per request", () => {
  function createDb(schema: string): BetterSqlite3.Database {
    const raw = new BetterSqlite3(":memory:");
    raw.exec(schema);
    return raw;
  }

  it("prepares every database, not only the first", async () => {
    const tenants: Record<string, BetterSqlite3.Database> = { a: createDb(SCHEMA), b: createDb(SCHEMA) };
    const app = new Hono();
    app.route("/admin", tapemark({
      db: (c) => createSqliteAdapter(tenants[c.req.query("tenant")!]),
      prefix: "/admin",
      constraints: "relaxed",
    }));

    for (const [tenant, raw] of Object.entries(tenants)) {
      const body = new URLSearchParams({ name__label: `label of ${tenant}` });
      const saved = await app.request(`/admin/users/_config?tenant=${tenant}`, { method: "POST", body });
      expect(saved.headers.get("location")).toContain("flash=success");
      expect(raw.pragma("foreign_keys", { simple: true })).toBe(0);
    }
    const page = await app.request("/admin/users?tenant=b");
    expect(await page.text()).toContain("label of b");
  });

  it.each(["order items", "100%", "%41", "a/b", "été?#"])("serves a table named %s", async (name) => {
    const quoted = `"${name}"`;
    const raw = createDb(`
      CREATE TABLE ${quoted} (id INTEGER PRIMARY KEY, ${quoted} TEXT UNIQUE);
      INSERT INTO ${quoted} VALUES (1, 'taken');
    `);
    const app = new Hono();
    app.route("/admin", tapemark({ db: createSqliteAdapter(raw), prefix: "/admin" }));
    const url = `/admin/${encodeURIComponent(name)}`;

    expect(await (await app.request(url)).text()).toContain("taken");
    const refused = await app.request(`${url}/new`, {
      method: "POST",
      body: new URLSearchParams({ [name]: "taken" }),
    });
    expect(refused.headers.get("location")).toContain(`${url}/new?flash=error&msg=UNIQUE`);
    expect((await app.request(refused.headers.get("location")!)).status).toBe(200);
  });
});
