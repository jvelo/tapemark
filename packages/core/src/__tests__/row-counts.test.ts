/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { describe, it, expect } from "vitest";
import { TableRepository } from "../repository";
import { createTapemark } from "../router";
import { createTestDb } from "../test-utils";
import type { Database, TapemarkRequest } from "../types";

const SCHEMA = `
  CREATE TABLE authors (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT, author_id INTEGER REFERENCES authors);
  CREATE TABLE loose (title TEXT);
  CREATE VIEW titles AS SELECT title FROM posts;
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10120)
    INSERT INTO authors SELECT i, 'author ' || i FROM n;
  INSERT INTO posts SELECT id, 'post ' || id, id FROM authors;
  INSERT INTO loose SELECT title FROM posts;
`;

/** Records each query that `prepare` receives. */
function spy(db: Database): { db: Database; queries: string[] } {
  const queries: string[] = [];
  return {
    queries,
    db: {
      prepare(query) {
        queries.push(query);
        return db.prepare(query);
      },
    },
  };
}

function setup(schema = SCHEMA) {
  const { db, queries } = spy(createTestDb(schema).db);
  const core = createTapemark({
    db,
    tables: { posts: { actions: { touch: { label: "touch", handler: (_pk, ctx) =>
      ctx.update({ title: "touched" }).then(() => ({ success: true })) } } } },
  });
  const request = async (path: string, overrides: Partial<TapemarkRequest> = {}) => {
    queries.length = 0;
    return core.handle({ method: "GET", path, params: {}, query: {}, ...overrides });
  };
  const counts = () => queries.filter((q) => /count\s*\(/i.test(q));
  return { request, queries, counts };
}

const bounded = (table: string, where = "") =>
  `SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM "${table}"${where} LIMIT 10001)`;

describe("COUNT queries", () => {
  it.each<[string, Partial<TapemarkRequest>, string[]]>([
    ["/", {}, [bounded("authors"), bounded("loose"), bounded("posts")]],
    ["/posts", {}, [bounded("posts")]],
    ["/titles", {}, [bounded("titles")]],
    ["/posts", { query: { page: "203" } }, []],
    ["/authors/_lookup", {}, [bounded("authors")]],
    ["/authors/_lookup", { query: { q: "author" } }, [bounded("authors", ' WHERE "name" LIKE ?')]],
    ["/authors/_lookup", { query: { value: "1" } }, []],
    ["/posts/1", {}, []],
    ["/loose/_row/1", {}, []],
    ["/posts/new", {}, []],
    ["/posts/_config", {}, []],
    ["/posts/_config", { method: "POST", body: {} }, []],
    ["/posts/new", { method: "POST", body: { title: "new" } }, []],
    ["/posts/1", { method: "POST", body: { title: "edited" } }, []],
    ["/posts/1/_action/touch", { method: "POST" }, []],
    ["/posts/2/delete", { method: "POST" }, []],
    ["/posts/_bulk-delete", { method: "POST", body: { pk: ["3", "4"] } }, []],
    ["/loose/_row/1", { method: "POST", body: { title: "edited" } }, []],
    ["/loose/_row/1/delete", { method: "POST" }, []],
  ])("%s %o", async (path, overrides, expected) => {
    const { request, counts } = setup();
    await request("/authors/_config"); // creates the tables of tapemark

    const res = await request(path, overrides);

    expect(res.status).toBeLessThan(400);
    expect(res.redirect ?? "").not.toMatch(/flash=(error|warning)/);
    expect(counts()).toEqual(expected);
  });
});

describe("schema queries", () => {
  it.each(["/posts", "/posts/1", "/posts/new", "/authors/_lookup", "/loose/_row/0"])("%s reads each part once", async (path) => {
    const { request, queries } = setup();
    await request("/");

    await request(path);

    const schemaQueries = queries.filter((q) => /sqlite_master|PRAGMA/.test(q));
    expect(schemaQueries.length).toBeGreaterThan(0);
    expect(new Set(schemaQueries).size).toBe(schemaQueries.length);
  });

  it("notice a schema change between requests", async () => {
    const { db, raw } = createTestDb("CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1)");
    const core = createTapemark({ db });
    const repo = new TableRepository(db);
    const list = () => core.handle({ method: "GET", path: "/t", params: {}, query: {} });
    expect((await list()).html).not.toContain("added");
    await repo.getRows("t");

    raw.exec("ALTER TABLE t ADD COLUMN added TEXT");

    expect((await list()).html).toContain("added");
    expect((await repo.getRows("t")).columns).toHaveLength(2);
  });
});

describe("pagination", () => {
  const pager = (html: string) =>
    html.match(/<div class="tm-pager">(.*?)<\/div>/s)?.[1].replace(/<a href="[^"]*page=(\d+)">/g, "[$1 ").replace(/<\/a>/g, "]").replace(/<[^>]*>/g, "");

  it.each([
    ["1", "1–50 of 10,000+[2 next]"],
    ["200", "[199 prev]9951–10000 of 10,000+[201 next]"],
    ["201", "[200 prev]10001–10050[202 next]"],
    ["203", "[202 prev]10101–10120 of 10,120"],
    ["204", "[203 prev]0 of 10,000+"],
    ["-3", "1–50 of 10,000+[2 next]"],
  ])("page %s of a table beyond the cap", async (page, expected) => {
    const { request } = setup();
    expect(pager((await request("/posts", { query: { page } })).html!)).toBe(expected);
  });

  it.each([
    [0, "(0)", undefined],
    [50, "(50)", undefined],
    [51, "(51)", "1–50 of 51[2 next]"],
    [10_000, "(10,000)", "1–50 of 10,000[2 next]"],
    [10_001, "(10,000+)", "1–50 of 10,000+[2 next]"],
  ])("%i rows", async (rows, header, expected) => {
    const { request } = setup(`CREATE TABLE posts (id INTEGER PRIMARY KEY);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows})
      INSERT INTO posts SELECT i FROM n WHERE i <= ${rows}`);
    const html = (await request("/posts")).html!;
    expect(html).toContain(header);
    expect(pager(html)).toBe(expected);
  });

  it("rejects a page below 1", async () => {
    const { db } = createTestDb("CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1)");
    await expect(new TableRepository(db).getRows("t", 0)).rejects.toThrow("Pages start at 1");
  });

  it("pages lookups past the cap", async () => {
    const { request } = setup();
    const lookup = async (offset: number) =>
      JSON.parse((await request("/authors/_lookup", { query: { offset: String(offset) } })).html!);

    expect(await lookup(10_040)).toMatchObject({ total: 10_000, isTotalCapped: true, hasNextPage: true });
    const last = await lookup(10_100);
    expect(last.results).toHaveLength(20);
    expect(last).toMatchObject({ total: 10_120, isTotalCapped: false, hasNextPage: false });
  });
});

describe("home page", () => {
  it("caps the count of tables and does not count views", async () => {
    const { request } = setup();
    const html = (await request("/")).html!;
    expect(html).toMatch(/href="\/posts">posts<\/a><\/td><td class="tm-muted">10,000\+</);
    expect(html).toMatch(/href="\/titles">titles<\/a><\/td><td class="tm-muted">—</);
  });
});
