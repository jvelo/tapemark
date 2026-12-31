/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { describe, it, expect } from "vitest";
import { createTapemark } from "../router";
import { quoteIdentifier as q } from "../sql";
import { createTestDb } from "../test-utils";
import type { TableHooks, TableOptions, TapemarkRequest } from "../types";

const NAMES = [
  "order items",
  "order-items",
  "order.items",
  "it's",
  'say "hi"',
  "100%",
  "%41",
  "a/b",
  "a,b",
  "what?",
  "#1",
  "été",
  "数据",
  "select",
  "a&b<c>",
  "a+b=c;d",
  "x__opt__y",
  "constructor",
  "'; DROP TABLE users;--",
  'x"; DROP TABLE users;--',
  "x) WITHOUT ROWID",
];

/** A browser resolves links and strips fragments. */
function browserPath(href: string): { path: string; query: Record<string, string> } {
  const url = new URL(href, "http://localhost");
  return { path: url.pathname.replace(/^\/admin/, "") || "/", query: Object.fromEntries(url.searchParams) };
}

const unescape = (html: string) =>
  html.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

/** A database where the table, its key and its other columns all use `name`. */
function setup(name: string, { hidden = false, isReadonly = false } = {}) {
  const { db, raw } = createTestDb(`
    CREATE TABLE users (id INTEGER PRIMARY KEY);
    CREATE TABLE ${q(name)} (${q(name)} INTEGER PRIMARY KEY, ${q(`${name} 2`)} TEXT);
    CREATE TABLE ${q(`${name} loose`)} (${q(name)} TEXT);
    CREATE TABLE child (id INTEGER PRIMARY KEY, ${q(name)} INTEGER REFERENCES ${q(name)});
    INSERT INTO ${q(name)} VALUES (1, 'first'), (2, 'second'), (3, 'third');
    INSERT INTO ${q(`${name} loose`)} VALUES ('floating');
    INSERT INTO child VALUES (1, 3);
  `);
  const events: unknown[] = [];
  const hooks: TableHooks = {
    afterInsert: (row) => void events.push(["insert", row[name]]),
    afterUpdate: (pk, patch) => void events.push(["update", pk[name], patch]),
    afterDelete: (pk) => void events.push(["delete", pk[name]]),
  };
  const core = createTapemark({
    db,
    prefix: "/admin",
    tables: {
      [name]: {
        hidden,
        readonly: isReadonly,
        hooks,
        actions: {
          [name]: {
            label: "act",
            display: { list: true },
            group: name,
            handler: async (_pk, ctx) => {
              await ctx.update({ [`${name} 2`]: "acted" });
              return { success: true };
            },
          },
        },
      },
    },
  });
  const request = (href: string, overrides: Partial<TapemarkRequest> = {}) =>
    core.handle({ method: "GET", params: {}, ...browserPath(href), ...overrides });
  const get = async (href: string) => {
    const res = await request(href);
    expect(res.status, href).toBe(200);
    const ids = [...res.html!.matchAll(/ id="([^"]*)"/g)].map((m) => m[1]);
    expect(ids.filter((id) => /\s/.test(id))).toEqual([]);
    for (const [, id] of res.html!.matchAll(/ (?:for|form|popovertarget)="([^"]*)"/g)) {
      if (!res.html!.includes("<tm-reference-input")) expect(ids).toContain(id);
    }
    return res.html!;
  };
  const post = async (href: string, body: TapemarkRequest["body"] = {}) => {
    const res = await request(href, { method: "POST", body });
    expect(res.status, href).toBe(302);
    expect(res.redirect, href).toContain("flash=success");
    expect(res.redirect).toMatch(/^[\x21-\x7e]+$/);
    await get(res.redirect!);
    return res;
  };
  const rows = () => raw.prepare(`SELECT * FROM ${q(name)}`).raw().all();
  const tableNames = () => raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all();
  return { request, get, post, rows, events, tableNames, raw };
}

const link = (html: string, pattern: RegExp) => {
  const href = [...html.matchAll(/(?:href|action)="([^"]*)"/g)].map((m) => unescape(m[1])).find((h) => pattern.test(h));
  expect(href, String(pattern)).toBeDefined();
  return href!;
};

describe.each(NAMES)("a table and columns named %s", (name) => {
  const base = `/admin/${encodeURIComponent(name)}`;

  it("work on every page, following the links", async () => {
    const { get, post, rows, events, tableNames } = setup(name);
    const second = `${name} 2`;

    const home = unescape(await get("/admin"));
    expect(home).toContain(`<a href="${base}">${name}</a>`);

    const list = await get(base);
    expect(unescape(list)).toContain(`<th class="tm-pk-col">${name} ●</th>`);
    await get(link(list, /\/_config$/));
    const create = await get(link(list, /\/new$/));
    expect(unescape(create)).toContain(`name="${second}"`);

    await post(link(create, /\/new$/), { [second]: "fourth" });
    const row = await get(link(list, /\/1$/));
    await post(link(row, /\/1$/), { [second]: "edited" });
    await post(link(row, /_action/));
    await post(link(list, /\/2\/_action/), { _back: "table" });
    await post(link(row, /\/delete$/));
    await post(link(list, /_bulk-delete$/), { pk: ["2"], page: "1" });

    expect(rows()).toEqual([[3, "third"], [4, "fourth"]]);
    expect(events).toEqual([
      ["insert", 4],
      ["update", "1", { [second]: "edited" }],
      ["update", "1", { [second]: "acted" }],
      ["update", "2", { [second]: "acted" }],
      ["delete", "1"],
      ["delete", "2"],
    ]);
    expect(tableNames()).toContain("users");
  });

  it("work without a primary key", async () => {
    const { get, post, raw } = setup(name);
    const loose = `/admin/${encodeURIComponent(`${name} loose`)}`;

    const row = await get(link(await get(loose), /_row\/0$/));
    await post(link(row, /_row\/0\?/), { [name]: "moored" });
    expect(raw.prepare(`SELECT * FROM ${q(`${name} loose`)}`).pluck().all()).toEqual(["moored"]);
    await post(link(row, /_row\/0\/delete/));
  });

  it("save their display settings", async () => {
    const { get, post } = setup(name);

    await post(`${base}/_config`, {
      [`${name}__label`]: "renamed",
      [`${name} 2__display`]: "text",
      [`${name} 2__opt__maxLength`]: "3",
    });

    const list = await get(base);
    expect(list).toContain("renamed");
    expect(list).toContain(">fir…</a>");
  });

  it("can be referenced and looked up", async () => {
    const { get, request } = setup(name);

    expect(await get("/admin/child")).toContain(
      `<a href="${base}/3" class="tm-cell-ref">third</a>`,
    );
    const form = unescape(await get("/admin/child/1"));
    expect(form).toContain(`data-table="${name}"`);

    const lookup = await request(`${base}/_lookup?q=sec&label=${encodeURIComponent(`${name} 2`)}`);
    expect(JSON.parse(lookup.html!).results).toEqual([{ value: 2, label: "second" }]);
  });

  it("obey hidden and readonly", async () => {
    const hidden = setup(name, { hidden: true });
    for (const path of ["", "/1", "/new", "/_config", "/_lookup"]) {
      expect((await hidden.request(base + path)).status).toBe(404);
    }
    expect(unescape((await hidden.request("/admin")).html!)).not.toContain(`>${name}</a>`);

    const readonly = setup(name, { isReadonly: true });
    const res = await readonly.request(`${base}/1/delete`, { method: "POST" });
    expect(res.status).toBe(403);
  });
});

describe("table names in URLs", () => {
  it("match like SQLite and lead back to the declared spelling", async () => {
    const { get, request } = setup("Order Items");

    expect(await get("/admin/ORDER%20items")).toContain('action="/admin/Order%20Items/_bulk-delete"');
    const res = await request("/admin/order%20items/_config", {
      method: "POST",
      body: { "Order Items__label": "renamed" },
    });
    expect(res.redirect).toMatch(/^\/admin\/Order%20Items\?/);
    expect(await get("/admin/Order%20Items")).toContain("renamed");
  });

  it("fold ASCII letters only", async () => {
    const { request } = setup("été");
    expect((await request("/admin/ÉTÉ")).status).toBe(404);
  });

  it("are data, not SQL", async () => {
    const { request, tableNames } = setup("t");
    for (const name of ["'; DROP TABLE users;--", '" UNION SELECT 1 --', "users;", "users--", "main.users", '"users"']) {
      const path = `/admin/${encodeURIComponent(name)}`;
      expect((await request(path)).status, name).toBe(404);
      expect((await request(`${path}/new`, { method: "POST", body: { id: "1" } })).status, name).toBe(404);
    }
    expect(tableNames()).toContain("users");
  });

  it("obey hidden and readonly when empty", async () => {
    const { db, raw } = createTestDb('CREATE TABLE "" (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO "" VALUES (1, \'secret\')');
    const request = (tables: Record<string, TableOptions>, path: string, method = "GET") =>
      createTapemark({ db, tables }).handle({ method, path, params: {}, query: {} });

    expect((await request({}, "//1")).html).toContain("secret");
    for (const path of ["//1", "//_lookup", "//new", "//_config", "//_row/0"]) {
      expect((await request({ "": { hidden: true } }, path)).status, path).toBe(404);
    }
    expect((await request({ "": { readonly: true } }, "//1/delete", "POST")).status).toBe(403);
    expect(raw.prepare('SELECT COUNT(*) FROM ""').pluck().get()).toBe(1);
  });

  it("survive the redirect after a virtual row moves", async () => {
    const { db } = createTestDb('CREATE VIRTUAL TABLE "r#1" USING rtree(id, x0, x1); INSERT INTO "r#1" VALUES (1, 0.5, 2.5)');
    const res = await createTapemark({ db }).handle({
      method: "POST", path: "/r%231/_row/0", params: {}, query: { rowid: "1" }, body: { id: "7" },
    });
    expect(res.redirect).toBe("/r%231?flash=success&msg=row%20updated");
  });

  it("survive the redirect after a failed write", async () => {
    const { request, raw } = setup("été 1");
    raw.exec(`CREATE TRIGGER no BEFORE INSERT ON "été 1" BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    // Some adapters pass the path partly decoded.
    const res = await request("", { method: "POST", path: "/été 1/new", body: { "été 1 2": "x" } });
    expect(res.redirect).toBe("/admin/%C3%A9t%C3%A9%201/new?flash=error&msg=refused");
  });
});
