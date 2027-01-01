/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { createTapemark, type TapemarkCore } from "../router";
import { createTestDb } from "../test-utils";
import type { Database, TapemarkOptions, TapemarkRequest, TapemarkResponse } from "../types";
import type BetterSqlite3 from "better-sqlite3";

const SCHEMA = `
  CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, code TEXT, data BLOB);
  CREATE INDEX users_code ON users(code);
  INSERT INTO users VALUES (1, 'Alice', '7', x'0001'), (2, 'Bob', '007', NULL);
  CREATE TABLE secrets (token TEXT);
  INSERT INTO secrets VALUES ('s3cret');
  CREATE VIRTUAL TABLE docs USING fts4(body);
  INSERT INTO docs VALUES ('one');
  INSERT INTO docs VALUES ('two');
`;
const CONSOLE = "/_tapemark_sql";

let db: Database;
let raw: BetterSqlite3.Database;
let core: TapemarkCore;

function setUp(options: Partial<TapemarkOptions> = {}) {
  ({ db, raw } = createTestDb(SCHEMA));
  core = createTapemark({ db, sqlConsole: true, ...options });
}

function get(path: string, query: Record<string, string> = {}, extra: Partial<TapemarkRequest> = {}) {
  return core.handle({ method: "GET", path, params: {}, query, crossOrigin: false, ...extra });
}

function post(path: string, body: Record<string, string> = {}) {
  return core.handle({ method: "POST", path, params: {}, query: {}, body, crossOrigin: false });
}

const run = (sql: string, params: Record<string, string> = {}) => get(CONSOLE, { sql, ...params });

/** Text of every result cell, row by row. */
function cells(res: TapemarkResponse): string[] {
  return [...(res.html ?? "").matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((m) => m[1].replace(/<[^>]*>/g, ""));
}

function headers(res: TapemarkResponse): string[] {
  return [...(res.html ?? "").matchAll(/<th>(.*?)<\/th>/g)].map((m) => m[1]);
}

beforeEach(() => setUp());

const ATTACKS = [
  "INSERT INTO users (name) VALUES ('x')",
  "INSERT INTO users (name) VALUES ('x') RETURNING *",
  "UPDATE users SET name = 'x'",
  "UPDATE users SET name = 'x' RETURNING *",
  "DELETE FROM users",
  "DELETE FROM users RETURNING *",
  "REPLACE INTO users (id) VALUES (1)",
  "DROP TABLE users",
  "CREATE TABLE x (a)",
  "ALTER TABLE users RENAME TO x",
  "PRAGMA user_version = 5",
  "ATTACH ':memory:' AS x",
  "VACUUM",
  "REINDEX",
  "ANALYZE",
  "BEGIN",
  "EXPLAIN DELETE FROM users",
  "WITH t AS (SELECT 1) DELETE FROM users",
  "WITH t AS (SELECT 1) INSERT INTO users (name) SELECT 'x' FROM t RETURNING *",
  "WITH t AS (DELETE FROM users RETURNING *) SELECT * FROM t",
  "SELECT * FROM (DELETE FROM users RETURNING *)",
  "SELECT 1; DELETE FROM users",
  "SELECT 1); DELETE FROM users; --",
  "SELECT 1\n); DELETE FROM users; SELECT * FROM (SELECT 1",
  "SELECT 1 /* ( */ ) ; DELETE FROM users; --",
  "SELECT 1 -- (\n) ; DELETE FROM users; --",
  "SELECT '(' ) ; DELETE FROM users; --",
  "SELECT 'a''(' ) ; DELETE FROM users; --",
  'SELECT "a""(" ) ; DELETE FROM users; --',
  "SELECT [a''(] ) ; DELETE FROM users; --",
  "SELECT [a[(]) ; DELETE FROM users; --",
  "SELECT `'` ) ; DELETE FROM users; -- '",
  "SELECT 'unterminated ) ; DELETE FROM users; --",
  "SELECT 1 /* unterminated ) ; DELETE FROM users; --",
  "SELECT 1 /*/ ) ; DELETE FROM users; --",
  // SQLite reads `$a(')` as one variable name.
  "SELECT $a(') ) ; DELETE FROM users; -- ')",
  "SELECT :a(') ) ; DELETE FROM users; -- ')",
  "SELECT 1\0 ) ; DELETE FROM users; --",
  "SELECT 1 ) ; DELETE FROM users; --\0",
  // These two run ANALYZE when the pragma is read.
  "SELECT * FROM pragma_optimize(65538)",
  "SELECT * FROM main . pragma_optimize(65538)",
  'SELECT * FROM "PRAGMA_optimize"(65538)',
  "SELECT * FROM [pragma_optimize](65538)",
  "SELECT * FROM `pragma_optimize`(65538)",
  "SELECT * FROM 'pragma_optimize'(65538)",
  "SELECT * FROM/**/pragma_optimize(65538)",
  "SELECT * FROM\uFEFFpragma_optimize(65538)",
  "SELECT * FROM pragma_journal_mode",
  // This one merges a full-text index.
  "SELECT optimize(docs) FROM docs LIMIT 1",
  'SELECT "optimize" /* */ (docs) FROM docs LIMIT 1',
  "SELECT OPTIMIZE -- \n (docs) FROM docs LIMIT 1",
  "SELECT load_extension('evil')",
];

describe("the SQL console cannot write", () => {
  it.each(ATTACKS)("%j", async (sql) => {
    await get("/"); // Creates the internal tables.
    const before = raw.serialize();

    for (const params of [undefined, { ":a": "1" }]) {
      const res = await run(sql, params);
      if (!res.html?.includes("Fill in the parameters")) expect(res.status).toBe(400);
      expect(cells(res)).toEqual([]);
    }

    expect(raw.serialize().equals(before)).toBe(true);
    expect(raw.inTransaction).toBe(false);
  });
});

describe("running a query", () => {
  it("shows rows and column names, in the order of the query", async () => {
    const res = await run("SELECT name, id FROM users ORDER BY id DESC; -- newest first");
    expect(res.status).toBe(200);
    expect(headers(res)).toEqual(["name", "id"]);
    expect(cells(res)).toEqual(["Bob", "2", "Alice", "1"]);
    expect(res.html).toContain("2 rows");
    expect(res.html).toContain("-- newest first</textarea>");
  });

  it("keeps columns that have the same name", async () => {
    const res = await run("SELECT a.name, b.name FROM users a JOIN users b ON a.id < b.id");
    expect(headers(res)).toEqual(["name", "name:1"]);
    expect(cells(res)).toEqual(["Alice", "Bob"]);
  });

  it("shows NULL, BLOBs, large integers and markup", async () => {
    const res = await run("SELECT NULL AS a, data, 9007199254740993 AS c, '<b>' AS d FROM users WHERE id = 1");
    expect(cells(res)).toEqual(["null", "BLOB · 2 bytes", "9007199254740993", "&lt;b&gt;"]);
  });

  it("says when there are no rows", async () => {
    const res = await run("SELECT * FROM users WHERE id = 9");
    expect(res.status).toBe(200);
    expect(res.html).toContain("no rows");
  });

  it("stops at 1,000 rows and says so", async () => {
    const count = (limit: string) =>
      run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n ${limit}) SELECT i FROM n`);

    const capped = await count("");
    expect(cells(capped)).toHaveLength(1000);
    expect(capped.html).toContain("Only the first 1,000 rows are shown");

    const exact = await count("LIMIT 1000");
    expect(cells(exact)).toHaveLength(1000);
    expect(exact.html).not.toContain("Only the first");
  });

  it("shows an error next to the SQL", async () => {
    const res = await run("SELECT * FROM nope WHERE a < '</textarea>'");
    expect(res.status).toBe(400);
    expect(res.html).toContain("no such table: nope");
    expect(res.html).toContain("SELECT * FROM nope WHERE a &lt; ");
    expect(res.html).not.toContain("'</textarea>");
  });

  it("shows an empty editor without SQL", async () => {
    const res = await get(CONSOLE);
    expect(res.status).toBe(200);
    expect(res.html).not.toContain("tm-flash");
  });

  it.each([true, undefined])("does not run when crossOrigin is %s", async (crossOrigin) => {
    const res = await get(CONSOLE, { sql: "SELECT token FROM secrets" }, { crossOrigin });
    expect(res.status).toBe(200);
    expect(cells(res)).toEqual([]);
    expect(res.html).toContain("SELECT token FROM secrets</textarea>");
    expect(res.html).toContain("has not run");
  });
});

describe("parameters", () => {
  it("asks for values before it runs", async () => {
    const res = await run("SELECT name FROM users WHERE id = :id");
    expect(res.html).toContain('name=":id"');
    expect(res.html).toContain("Fill in the parameters");
    expect(cells(res)).toEqual([]);
  });

  it.each([
    ["an INTEGER column", "SELECT name FROM users WHERE id = :v", "1", ["Alice"]],
    ["a TEXT column", "SELECT name FROM users WHERE code = :v", "7", ["Alice"]],
    ["a TEXT column with leading zeros", "SELECT name FROM users WHERE code = :v", "007", ["Bob"]],
    ["an expression", "SELECT name FROM users WHERE length(code) = :v", "3", ["Bob"]],
    ["LIMIT", "SELECT name FROM users ORDER BY id LIMIT :v", "1", ["Alice"]],
    ["every place that repeats it", "SELECT :v, :v", "x", ["x", "x"]],
    ["typeof, for a fraction", "SELECT typeof(:v)", "1.5", ["real"]],
    ["typeof, for inexact text", "SELECT typeof(:v)", "1.50", ["text"]],
    ["an integer beyond 2^53", "SELECT :v = 9007199254740993", "9007199254740993", ["1"]],
    ["the largest integer", "SELECT :v = 9223372036854775807", "9223372036854775807", ["1"]],
    ["typeof, beyond 64 bits", "SELECT typeof(:v)", "9223372036854775808", ["text"]],
    ["a fraction of 15 digits", "SELECT :v = 0.123456789012345", "0.123456789012345", ["1"]],
    ["a small fraction in a TEXT column", "SELECT :v = CAST('0.000001' AS TEXT)", "0.000001", ["1"]],
    ["a long fraction, as text", "SELECT typeof(:v)", "0.1234567890123456", ["text"]],
    ["typeof, for nothing", "SELECT typeof(:v)", "", ["text"]],
    ["SQL, as text", "SELECT :v", "1) UNION SELECT token FROM secrets --", ["1) UNION SELECT token FROM secrets --"]],
  ])("compares with %s", async (_label, sql, value, expected) => {
    expect(cells(await run(sql, { ":v": value }))).toEqual(expected);
  });
});

describe("saved queries", () => {
  const QUERY = { name: "Everyone", description: "All <users>", sql: "SELECT name\r\nFROM users" };

  /** Save {@link QUERY} and return its page. */
  const save = async () => (await post(CONSOLE, QUERY)).redirect!.split("?")[0];

  it("saves a query, lists it on the index and opens it with its rows", async () => {
    const { redirect } = await post(CONSOLE, QUERY);
    expect(redirect).toMatch(/^\/_tapemark_sql\/[0-9a-f]{16}\?flash=success&msg=query%20saved$/);
    const [url] = redirect!.split("?");

    const index = (await get("/")).html;
    expect(index).toContain(`<a href="${url}">Everyone</a>`);
    expect(index).toContain("All &lt;users&gt;");

    const opened = await get(url);
    expect(opened.html).toContain("SELECT name\nFROM users</textarea>");
    expect(cells(opened)).toEqual(["Alice", "Bob"]);
  });

  it("runs an edited query without saving it", async () => {
    const url = await save();
    expect(cells(await get(url, { sql: "SELECT 5" }))).toEqual(["5"]);
    expect(cells(await get(url))).toEqual(["Alice", "Bob"]);
  });

  it("does not run a saved query for another site", async () => {
    const url = await save();
    expect(cells(await get(url, {}, { crossOrigin: true }))).toEqual([]);
  });

  it("updates and deletes", async () => {
    const url = await save();
    const updated = await post(url, { name: "One", description: "", sql: "SELECT 1" });
    expect(updated.redirect).toContain("flash=success");
    expect(raw.prepare("SELECT name, description, sql FROM _tapemark_saved_queries").all())
      .toEqual([{ name: "One", description: "", sql: "SELECT 1" }]);

    expect((await post(`${url}/delete`)).redirect).toContain("flash=success");
    expect((await get(url)).status).toBe(404);
    expect((await get("/")).html).not.toContain("saved queries");
  });

  it("keeps an edit when someone deleted the query before the save", async () => {
    const url = await save();
    await post(`${url}/delete`);
    const res = await post(url, { ...QUERY, sql: "SELECT 42" });
    expect(res.status).toBe(400);
    expect(res.html).toContain("someone deleted this query");
    expect(res.html).toContain("SELECT 42</textarea>");
    expect(res.html).toContain(`<form action="${CONSOLE}"`);
  });

  it("keeps an edit when someone deletes the query during the save", async () => {
    const url = await save();
    const racing: Database = {
      prepare(query) {
        if (query.startsWith("UPDATE")) raw.exec("DELETE FROM _tapemark_saved_queries");
        return db.prepare(query);
      },
    };
    core = createTapemark({ db: racing, sqlConsole: true });
    const res = await post(url, { ...QUERY, sql: "SELECT 42" });
    expect(res.status).toBe(400);
    expect(res.html).toContain("someone deleted this query");
    expect(res.html).toContain("SELECT 42</textarea>");
    expect(res.html).toContain(`<form action="${CONSOLE}"`);
  });

  it.each([
    [{ name: " ", sql: "SELECT 42" }, "enter a name"],
    [{ name: "x", sql: " " }, "enter a query"],
  ])("rejects %j and keeps the input", async (body, message) => {
    const res = await post(CONSOLE, body);
    expect(res.status).toBe(400);
    expect(res.html).toContain(message);
    expect(res.html).toContain(`${body.sql}</textarea>`);
    expect(raw.prepare("SELECT count(*) FROM _tapemark_saved_queries").pluck().get()).toBe(0);
  });
});

describe("access", () => {
  it("does not exist unless it is enabled", async () => {
    setUp({ sqlConsole: undefined });
    for (const path of [CONSOLE, `${CONSOLE}/1`]) {
      expect((await get(path, { sql: "SELECT 1" })).status).toBe(404);
      expect((await post(path, { name: "x", sql: "SELECT 1" })).status).toBe(404);
    }
    expect((await post(`${CONSOLE}/1/delete`)).status).toBe(404);
    expect((await get("/")).html).not.toContain(CONSOLE);
  });

  it("is linked from the index, under the prefix", async () => {
    setUp({ prefix: "/admin" });
    expect((await get("/")).html).toContain('href="/admin/_tapemark_sql"');
  });

  it("goes through authorize", async () => {
    setUp({ authorize: async (req) => !req.path.startsWith(CONSOLE) });
    expect((await run("SELECT 1")).status).toBe(403);
    expect((await get("/")).status).toBe(200);
  });

  it("reads hidden tables", async () => {
    setUp({ tables: { secrets: { hidden: true } } });
    expect(cells(await run("SELECT token FROM secrets"))).toEqual(["s3cret"]);
  });

  it("runs but does not save in readonly mode, without the internal table", async () => {
    setUp({ readonly: true });
    const before = raw.serialize();

    const res = await run("SELECT name FROM users");
    expect(cells(res)).toEqual(["Alice", "Bob"]);
    expect(res.html).not.toContain('formmethod="post"');
    expect((await get("/")).status).toBe(200);
    expect((await get(`${CONSOLE}/1`)).status).toBe(404);
    for (const path of [CONSOLE, `${CONSOLE}/1`, `${CONSOLE}/1/delete`]) {
      expect((await post(path, { name: "x", sql: "SELECT 1" })).status).toBe(403);
    }
    expect(raw.serialize().equals(before)).toBe(true);
  });
});
