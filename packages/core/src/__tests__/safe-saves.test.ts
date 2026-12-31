/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { describe, it, expect } from "vitest";
import { createTapemark } from "../router";
import { ConflictError } from "../errors";
import { TableRepository } from "../repository";
import { createTestDb } from "../test-utils";
import type { Database, RowPatch, TapemarkBaseOptions, TapemarkResponse } from "../types";

type Body = Record<string, string | string[]>;

function setup(schema: string, options: TapemarkBaseOptions = {}, wrap = (db: Database) => db) {
  const { db: base, raw } = createTestDb(schema);
  const db = wrap(base);
  const core = createTapemark({ db, ...options });
  const send = (method: string, url: string, body?: Body): Promise<TapemarkResponse> => {
    const { pathname, searchParams } = new URL(url, "http://x");
    return core.handle({
      method, path: pathname, params: {}, query: Object.fromEntries(searchParams), body,
    });
  };
  return {
    db,
    raw,
    get: (url: string) => send("GET", url),
    post: (url: string, body: Body = {}) => send("POST", url, body),
    configure: (table: string, columns: Record<string, unknown>) =>
      raw
        .prepare("INSERT INTO _tapemark_table_config (table_name, config) VALUES (?, ?)")
        .run(table, JSON.stringify({ columns })),
  };
}

const unescape = (text: string) =>
  text.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** What a browser puts in a control, per the HTML value sanitization rules. */
function sanitize(type: string, value: string): string {
  const line = value.replace(/[\r\n]/g, "");
  switch (type) {
    case "hidden":
      return value;
    case "color":
      return /^#[0-9a-f]{6}$/i.test(line) ? line.toLowerCase() : "#000000";
    case "datetime-local":
      return /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d)?$/.test(line)
        ? line.replace(" ", "T").replace(/(:\d\d):00$/, "$1")
        : "";
    case "number":
      return /^-?(\d+|\d*\.\d+)(e[+-]?\d+)?$/i.test(line) ? line : "";
    case "url":
      return line.trim();
  }
  return line;
}

/** The body a browser submits for the edit form in `html`. */
function formBody(html: string, edits: Record<string, string> = {}): Body {
  const form = html.match(/<form[^>]*id="tm-edit-form"[^]*?<\/form>/)![0];
  const body: Body = {};
  const crlf = (text: string) => text.replace(/\r\n?|\n/g, "\r\n");
  for (const [, tag, attributes, content] of form.matchAll(
    /<(input|textarea)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*\/?>(?:([^<]*)<\/textarea>)?/g,
  )) {
    const attribute = (name: string) =>
      attributes.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];
    const name = attribute("name");
    if (name === undefined) continue;
    const value = unescape(tag === "textarea" ? content.replace(/^\n/, "") : (attribute("value") ?? ""));
    body[unescape(name)] = crlf(
      (Object.hasOwn(edits, name) ? edits[name] : undefined) ?? (tag === "textarea" ? value : sanitize(attribute("type") ?? "text", value)),
    );
  }
  return body;
}

const formAction = (html: string, id = "tm-edit-form") =>
  unescape(html.match(new RegExp(`<form[^>]*id="${id}"[^>]*>`))![0].match(/action="([^"]*)"/)![1]);
const deleteAction = (html: string) =>
  unescape(html.match(/action="([^"]*\/delete[^"]*)"/)![1]);

describe("saving a row form", () => {
  const HARD_VALUES = `
    CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO parent VALUES (9007199254740993, 'big');
    CREATE TABLE t (
      id INTEGER PRIMARY KEY, edited TEXT,
      lines TEXT, leading TEXT, crlf TEXT, typeless, blob BLOB, disguised TEXT,
      big INTEGER, real REAL, word INTEGER, empty TEXT, null_text TEXT, required TEXT NOT NULL,
      color1 TEXT, color2 TEXT, color3 TEXT, date1 TEXT, date2 TEXT, date3 TEXT, date4 TEXT,
      url1 TEXT, url2 TEXT, ref INTEGER REFERENCES parent(id), nul TEXT
    );
    INSERT INTO t VALUES (
      1, 'before',
      'a' || char(10) || 'b', char(10) || char(10) || 'x', 'a' || char(13,10) || 'b', 'p' || char(10) || 'q',
      x'89504e47ff', x'00ff', 9223372036854775807, 1e300, 'abc', '', NULL, '',
      '', '#FFAA00', '#ffaa00', '2024-01-02T03:04:05Z', '2024-01-02 03:04', '2024-01-02T03:04:00', '2024-01-02T03:04',
      '/img/a.png', ' https://a.example ', 9007199254740993, 'a' || char(0) || 'b'
    );
  `;
  const CONFIG = {
    ...Object.fromEntries(["color1", "color2", "color3"].map((c) => [c, { display: "color" }])),
    ...Object.fromEntries(["date1", "date2", "date3", "date4"].map((c) => [c, { display: "datetime" }])),
    ...Object.fromEntries(["url1", "url2"].map((c) => [c, { display: "link" }])),
  };

  it("writes only the edited field, whatever the other fields hold", async () => {
    const patches: RowPatch[] = [];
    const app = setup(HARD_VALUES, {
      tables: { t: { hooks: { afterUpdate: (_pk, patch) => void patches.push(patch) } } },
    });
    await app.get("/");
    app.configure("t", CONFIG);
    const snapshot = () =>
      app.raw.prepare("SELECT * FROM t").safeIntegers().get() as Record<string, unknown>;
    const before = snapshot();

    const { html } = await app.get("/t/1");
    const res = await app.post("/t/1", formBody(html!, { edited: "after" }));

    expect(res.redirect).toContain("row%20updated");
    expect(snapshot()).toEqual({ ...before, edited: "after" });
    expect(patches).toEqual([{ edited: "after" }]);
  });

  it("keeps typed inputs for values they represent exactly", async () => {
    const app = setup(HARD_VALUES);
    await app.get("/");
    app.configure("t", CONFIG);
    const { html } = await app.get("/t/1");
    const typeOf = (name: string) =>
      html!.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`))![0].match(/type="([^"]*)"/)![1];

    expect([typeOf("color3"), typeOf("date4")]).toEqual(["color", "datetime-local"]);
    expect([typeOf("color1"), typeOf("date1"), typeOf("big"), typeOf("url1")]).toEqual([
      "text", "text", "text", "text",
    ]);
  });

  it("does not turn an empty color into black on create", async () => {
    const app = setup("CREATE TABLE t (id INTEGER PRIMARY KEY, c TEXT)");
    await app.get("/");
    app.configure("t", { c: { display: "color" } });
    expect((await app.get("/t/new")).html).not.toContain('type="color"');
  });

  it("treats an unchanged form as a no-op", async () => {
    let fired = 0;
    const app = setup("CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT); INSERT INTO t VALUES (1, 'x')", {
      tables: { t: { hooks: { afterUpdate: () => void fired++ } } },
    });
    const { html } = await app.get("/t/1");
    const res = await app.post("/t/1", formBody(html!));

    expect(res.redirect).toMatch(/^\/t\/1\?flash=success&msg=no%20changes/);
    expect(fired).toBe(0);
  });

  it("keeps the newline style of an edited text", async () => {
    const app = setup(`
      CREATE TABLE t (id INTEGER PRIMARY KEY, lf TEXT, crlf TEXT);
      INSERT INTO t VALUES (1, 'a' || char(10) || 'b', 'a' || char(13,10) || 'b');
    `);
    const { html } = await app.get("/t/1");
    await app.post("/t/1", formBody(html!, { lf: "a\nb\nc", crlf: "a\nb\nc" }));
    expect(app.raw.prepare("SELECT lf, crlf FROM t").get()).toEqual({
      lf: "a\nb\nc", crlf: "a\r\nb\r\nc",
    });
  });

  it("clears a field to NULL when the column allows it", async () => {
    const app = setup("CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT); INSERT INTO t VALUES (1, 'x')");
    const { html } = await app.get("/t/1");
    await app.post("/t/1", formBody(html!, { a: "" }));
    expect(app.raw.prepare("SELECT a FROM t").get()).toEqual({ a: null });
  });

  it("works when a column has the reserved field name", async () => {
    const app = setup(`
      CREATE TABLE t (id INTEGER PRIMARY KEY, _original TEXT, b TEXT, "constructor" TEXT);
      INSERT INTO t VALUES (1, 'x', '', 'c');
    `);
    const { html } = await app.get("/t/1");
    await app.post("/t/1", formBody(html!, { _original: "y" }));
    expect(app.raw.prepare("SELECT _original, b, constructor c FROM t").get()).toEqual({
      _original: "y", b: "", c: "c",
    });
  });

  it("writes every supplied field of a body without original values", async () => {
    const app = setup("CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b TEXT); INSERT INTO t VALUES (1, 'x', '')");
    await app.post("/t/1", { a: "x", b: "" });
    expect(app.raw.prepare("SELECT a, b FROM t").get()).toEqual({ a: "x", b: null });
  });

  it("handles custom inputs", async () => {
    const app = setup(
      `CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, tags TEXT);
       INSERT INTO t VALUES (1, 'x', 'one' || char(10) || 'two')`,
      {
        displayTypes: {
          tags: {
            name: "tags",
            description: "",
            schema: { type: "object", properties: {} },
            render: String,
            renderInput: (column, value) => `<textarea name="${column.name}">${value ?? ""}</textarea>`,
          },
        },
      },
    );
    await app.get("/");
    app.configure("t", { tags: { display: "tags" } });
    const save = async (edits: Record<string, string>) =>
      app.post("/t/1", formBody((await app.get("/t/1")).html!, edits));

    await save({ a: "y" });
    expect(app.raw.prepare("SELECT a, tags FROM t").get()).toEqual({ a: "y", tags: "one\ntwo" });
    await save({ tags: "three" });
    expect(app.raw.prepare("SELECT a, tags FROM t").get()).toEqual({ a: "y", tags: "three" });
  });

  it("compares the value that would be written", async () => {
    let fired = 0;
    const app = setup(
      "CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER, r REAL, a TEXT); INSERT INTO t VALUES (1, 2, 1, 'x')",
      { tables: { t: { hooks: { afterUpdate: () => void fired++ } } } },
    );
    const { html } = await app.get("/t/1");
    expect((await app.post("/t/1", formBody(html!, { n: "2.0" }))).redirect).toContain("no%20changes");
    expect(fired).toBe(0);

    const body = formBody(html!, { n: "3.0", r: "1e30" });
    expect((await app.post("/t/1", body)).redirect).toContain("row%20updated");
    expect((await app.post("/t/1", body)).redirect).toContain("no%20changes");
    expect(fired).toBe(1);

    app.raw.exec("UPDATE t SET a = ''");
    expect((await app.post("/t/1", formBody(html!, { a: "" }))).status).toBe(409);
  });

  it.each(["{", "[]", "null", '"x"', '{"a":{}}', '{"a":true}'])("rejects %s as original values", async (originals) => {
    const app = setup("CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT); INSERT INTO t VALUES (1, 'x')");
    expect((await app.post("/t/1", { a: "y", _original: originals })).status).toBe(400);
    expect(app.raw.prepare("SELECT a FROM t").get()).toEqual({ a: "x" });
  });
});

describe("concurrent edits", () => {
  const SCHEMA = `
    CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT COLLATE NOCASE, b TEXT);
    INSERT INTO t VALUES (1, 'a', 'b');
  `;

  it("merges edits to different columns", async () => {
    const app = setup(SCHEMA);
    const { html } = await app.get("/t/1");
    await app.post("/t/1", formBody(html!, { a: "A2" }));
    await app.post("/t/1", formBody(html!, { b: "B2" }));
    expect(app.raw.prepare("SELECT a, b FROM t").get()).toEqual({ a: "A2", b: "B2" });
  });

  it("rejects an edit to a changed column and keeps the input", async () => {
    let fired = 0;
    const app = setup(SCHEMA, { tables: { t: { hooks: { afterUpdate: () => void fired++ } } } });
    const { html } = await app.get("/t/1");
    app.raw.exec("UPDATE t SET a = 'theirs'");

    const res = await app.post("/t/1", formBody(html!, { a: "mine", b: "also mine" }));
    expect(res.status).toBe(409);
    expect(unescape(res.html!)).toContain('"a" changed');
    expect(unescape(res.html!)).toContain('now stored: "theirs"');
    expect(app.raw.prepare("SELECT a, b FROM t").get()).toEqual({ a: "theirs", b: "b" });
    expect(fired).toBe(0);

    const retry = formBody(res.html!);
    expect(retry).toMatchObject({ a: "mine", b: "also mine" });
    expect((await app.post("/t/1", retry)).status).toBe(302);
    expect(app.raw.prepare("SELECT a, b FROM t").get()).toEqual({ a: "mine", b: "also mine" });
  });

  it("shows the stored value of untouched columns after a conflict", async () => {
    const app = setup(SCHEMA);
    const { html } = await app.get("/t/1");
    app.raw.exec("UPDATE t SET a = 'theirs', b = 'theirs too'");
    const res = await app.post("/t/1", formBody(html!, { a: "mine" }));
    await app.post("/t/1", formBody(res.html!));
    expect(app.raw.prepare("SELECT a, b FROM t").get()).toEqual({ a: "mine", b: "theirs too" });
  });

  it.each([["'A'", 409], ["x'61'", 409], ["NULL", 409]])(
    "checks atomically with the write when the value becomes %s",
    async (value, status) => {
      let race = () => {};
      const app = setup(SCHEMA, {}, (db) => ({
        prepare(query) {
          if (query.startsWith("UPDATE")) race();
          return db.prepare(query);
        },
      }));
      const { html } = await app.get("/t/1");
      race = () => app.raw.exec(`UPDATE t SET a = ${value}`);
      const res = await app.post("/t/1", formBody(html!, { a: "mine" }));
      expect(res.status).toBe(status);
      expect(app.raw.prepare("SELECT quote(a) AS a FROM t").get()).toEqual({
        a: value === "x'61'" ? "X'61'" : value,
      });
    },
  );

  it("accepts the same form twice", async () => {
    const app = setup(SCHEMA);
    const body = formBody((await app.get("/t/1")).html!, { a: "twice" });
    await app.post("/t/1", body);
    expect((await app.post("/t/1", body)).redirect).toContain("no%20changes");
  });

  it("reports a row that has vanished", async () => {
    const app = setup(SCHEMA);
    const { html } = await app.get("/t/1");
    app.raw.exec("DELETE FROM t");
    expect((await app.post("/t/1", formBody(html!, { a: "x" }))).status).toBe(404);
    expect((await app.post("/t/1", { a: "x" })).status).toBe(404);
  });

  it("does not report a false conflict for an integer the driver rounds", async () => {
    // D1 returns every integer as a number.
    const round = (row: unknown) =>
      row &&
      Object.fromEntries(
        Object.entries(row).map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : v]),
      );
    const app = setup(
      "CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER, b TEXT); INSERT INTO t VALUES (1, 9007199254740993, 'b')",
      {},
      (db) => ({
        prepare(query) {
          const statement = db.prepare(query);
          const wrapped = {
            bind: (...values: unknown[]) => (statement.bind(...values), wrapped),
            all: async <T>() => (await statement.all()).map(round) as T[],
            first: async <T>() => round(await statement.first()) as T | null,
            run: () => statement.run(),
          };
          return wrapped;
        },
      }),
    );
    const stored = () => app.raw.prepare("SELECT CAST(n AS TEXT) n, b FROM t").get();

    await app.post("/t/1", formBody((await app.get("/t/1")).html!, { b: "c" }));
    expect(stored()).toEqual({ n: "9007199254740993", b: "c" });
    const res = await app.post(
      "/t/1",
      formBody((await app.get("/t/1")).html!, { n: "9007199254740995" }),
    );
    expect(res.status).toBe(302);
    expect(stored()).toEqual({ n: "9007199254740995", b: "c" });
  });
});

describe("BLOB values", () => {
  const SCHEMA = `
    CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b BLOB, c);
    INSERT INTO t VALUES (1, 'x', x'89504e47ff', 'editable'), (2, 'y', 'text', x'00');
  `;

  it("shows the size and no input", async () => {
    const app = setup(SCHEMA);
    const list = (await app.get("/t")).html!;
    expect(list).toContain("BLOB · 5 bytes");
    expect(list).toContain("BLOB · 1 byte<");

    const first = (await app.get("/t/1")).html!;
    expect(first).toContain("BLOB · 5 bytes");
    expect(first).not.toContain('name="b"');
    expect(first).toContain('name="c"');
    const second = (await app.get("/t/2")).html!;
    expect(second).toContain('name="b"');
    expect(second).not.toContain('name="c"');
  });

  it("recognizes the array of bytes that D1 returns", async () => {
    const app = setup(SCHEMA, {}, (db) => ({
      prepare: (query) => {
        const statement = db.prepare(query);
        const all = statement.all.bind(statement);
        statement.all = async <T>() =>
          (await all<Record<string, unknown>>()).map((row) =>
            row.b instanceof Uint8Array ? { ...row, b: [...row.b] } : row,
          ) as T[];
        return statement;
      },
    }));
    expect((await app.get("/t")).html).toContain("BLOB · 5 bytes");
  });

  it("is not overwritten by a form", async () => {
    const app = setup(SCHEMA);
    expect((await app.post("/t/1", { a: "z", b: "text" })).status).toBe(400);
    expect(app.raw.prepare("SELECT a, hex(b) b FROM t WHERE id = 1").get()).toEqual({
      a: "x", b: "89504E47FF",
    });
  });

  it("lets a custom display type render the bytes", async () => {
    const app = setup(SCHEMA, {
      displayTypes: {
        bytes: {
          name: "bytes",
          description: "",
          schema: { type: "object", properties: {} },
          render: (value) => `first byte ${(value as Uint8Array)[0]}`,
        },
      },
    });
    await app.get("/");
    app.configure("t", { b: { display: "bytes" } });
    expect((await app.get("/t")).html).toContain("first byte 137");
  });
});

describe("integers beyond 2^53", () => {
  const BIG = "9007199254740993";
  const SCHEMA = `
    CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO parent VALUES (${BIG}, 'big one');
    CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id), n INTEGER);
    INSERT INTO child VALUES (1, ${BIG}, ${BIG});
  `;

  it("stay exact in links, lookups, labels and edits", async () => {
    const app = setup(SCHEMA);
    expect((await app.get("/parent")).html).toContain(`href="/parent/${BIG}"`);
    expect((await app.get(`/parent/${BIG}`)).html).toContain("big one");
    const list = (await app.get("/child")).html!;
    expect(list).toContain("big one");
    expect(list).toContain(BIG);

    const { html } = await app.get("/child/1");
    expect(html).toContain(`value="${BIG}"`);
    await app.post("/child/1", formBody(html!, { n: "9007199254740995" }));
    expect(app.raw.prepare("SELECT CAST(n AS TEXT) n, typeof(n) t FROM child").get()).toEqual({
      n: "9007199254740995", t: "integer",
    });
  });

  it("are JSON strings in lookup results", async () => {
    const app = setup(SCHEMA);
    for (const url of ["/parent/_lookup", `/parent/_lookup?value=${BIG}`]) {
      expect(JSON.parse((await app.get(url)).html!)).toEqual({
        results: [{ value: BIG, label: "big one" }],
        total: 1,
        isTotalCapped: false,
        hasNextPage: false,
      });
    }
  });

  it("can be inserted as a primary key", async () => {
    const app = setup(SCHEMA);
    const res = await app.post("/parent/new", { id: "9007199254740995", name: "x" });
    expect(res.redirect).toContain("/parent/9007199254740995?");
  });
});

describe("rows without a primary key", () => {
  const SCHEMA = "CREATE TABLE t (a TEXT, b TEXT); INSERT INTO t VALUES ('one', '1'), ('two', '2'), ('three', '3')";
  const rows = (app: ReturnType<typeof setup>) =>
    app.raw.prepare("SELECT a FROM t").pluck().all();

  it("edits and deletes the rendered row after rows shift", async () => {
    const app = setup(SCHEMA);
    const html = (await app.get("/t/_row/1")).html!;
    app.raw.exec("DELETE FROM t WHERE a = 'one'");

    const res = await app.post(formAction(html), formBody(html, { a: "TWO" }));
    expect(rows(app)).toEqual(["TWO", "three"]);
    expect((await app.get(res.redirect!)).html).toContain("TWO");

    await app.post(deleteAction(html));
    expect(rows(app)).toEqual(["three"]);
    expect((await app.post(deleteAction(html))).redirect).toContain("flash=warning");
    expect((await app.post(formAction(html), formBody(html, { a: "x" }))).status).toBe(404);
    expect(rows(app)).toEqual(["three"]);
  });

  it("shares the conflict and blob rules", async () => {
    const app = setup(SCHEMA);
    const html = (await app.get("/t/_row/0")).html!;
    app.raw.exec("UPDATE t SET a = 'theirs', b = x'00' WHERE a = 'one'");
    const res = await app.post(formAction(html), formBody(html, { a: "mine" }));
    expect(res.status).toBe(409);
    expect(formBody(res.html!)).toMatchObject({ a: "mine" });
    expect((await app.post(formAction(html), { b: "text" })).status).toBe(400);
    expect((await app.post(formAction(html), formBody((await app.get("/t/_row/0")).html!))).redirect)
      .toContain("no%20changes");
  });

  it("returns to the same row when the database rejects the edit", async () => {
    const app = setup("CREATE TABLE t (a TEXT CHECK (a <> 'bad')); INSERT INTO t VALUES ('one'), ('two')");
    const html = (await app.get("/t/_row/1")).html!;
    app.raw.exec("DELETE FROM t WHERE a = 'one'");
    const res = await app.post(formAction(html), formBody(html, { a: "bad" }));
    expect(res.redirect).toContain("flash=error");
    expect((await app.get(res.redirect!)).html).toContain("two");
  });

  it("finds the rowid when user columns take its names", async () => {
    const app = setup(`
      CREATE TABLE t (rowid TEXT, _rowid TEXT, a TEXT);
      INSERT INTO t VALUES ('r', 'u', 'one'), ('r', 'u', 'two');
      CREATE TABLE hidden_id (rowid TEXT, OID TEXT, _rowid_ TEXT);
      INSERT INTO hidden_id VALUES ('1', '1', '1');
    `);
    const html = (await app.get("/t/_row/1")).html!;
    expect(formBody(html)).toMatchObject({ rowid: "r", _rowid: "u" });
    await app.post(formAction(html), formBody(html, { rowid: "changed" }));
    expect(app.raw.prepare("SELECT * FROM t").all()).toEqual([
      { rowid: "r", _rowid: "u", a: "one" },
      { rowid: "changed", _rowid: "u", a: "two" },
    ]);

    expect((await app.get("/hidden_id/_row/0")).html).toContain("view row");
    expect((await app.post("/hidden_id/_row/0/delete")).status).toBe(404);
  });

  it("keeps a rowid beyond 2^53 exact", async () => {
    const app = setup("CREATE TABLE t (a TEXT); INSERT INTO t (rowid, a) VALUES (9007199254740992, 'x'), (9007199254740993, 'y')");
    const html = (await app.get("/t/_row/1")).html!;
    await app.post(formAction(html), formBody(html, { a: "Y" }));
    expect(rows(app)).toEqual(["x", "Y"]);
  });

  it("edits and deletes in a virtual table", async () => {
    const app = setup("CREATE VIRTUAL TABLE t USING fts5(a, b); INSERT INTO t VALUES ('one', '1'), ('two', '2')");
    const html = (await app.get("/t/_row/1")).html!;
    await app.post(formAction(html), formBody(html, { a: "TWO" }));
    expect(rows(app)).toEqual(["one", "TWO"]);
    await app.post(deleteAction(html));
    expect(rows(app)).toEqual(["one"]);
  });

  it("sends tables with a primary key to the row page", async () => {
    const app = setup("CREATE TABLE t (id TEXT PRIMARY KEY, a TEXT) WITHOUT ROWID; INSERT INTO t VALUES ('k/1', 'x')");
    expect((await app.get("/t/_row/0")).redirect).toBe("/t/k%2F1");
    expect((await app.post("/t/_row/0", { a: "y" })).status).toBe(404);
    expect((await app.post("/t/_row/0/delete")).status).toBe(404);
  });

  it("shows view rows read-only", async () => {
    const app = setup(`${SCHEMA}; CREATE VIEW v AS SELECT * FROM t`);
    expect((await app.get("/v/_row/1")).html).toContain("view row");
    expect((await app.post("/v/_row/1", { a: "x" })).status).toBe(403);
  });
});

describe("deleting rows", () => {
  const SCHEMA = "CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1), (2), (3)";

  it("bulk delete fires afterDelete once per deleted row", async () => {
    const deleted: string[] = [];
    const app = setup(SCHEMA, {
      tables: { t: { hooks: { afterDelete: (pk) => void deleted.push(pk.id) } } },
    });
    const res = await app.post("/t/_bulk-delete", { pk: ["1", "3", "3", "99"], page: "2" });
    expect(deleted).toEqual(["1", "3"]);
    expect(res.redirect).toBe("/t?page=2&flash=success&msg=2%20rows%20deleted");
  });

  it("bulk delete survives failing hooks and reports them", async () => {
    const app = setup(SCHEMA, {
      tables: { t: { hooks: { afterDelete: (pk) => { throw new Error(`hook ${pk.id}`); } } } },
    });
    const res = await app.post("/t/_bulk-delete", { pk: ["1", "2", "3"] });
    expect(res.redirect).toContain("flash=warning");
    expect(decodeURIComponent(res.redirect!)).toContain("3 rows deleted — hook failed: hook 1; hook 2; hook 3");
    expect(app.raw.prepare("SELECT count(*) FROM t").pluck().get()).toBe(0);
  });

  it("bulk delete reports the rows the database refuses to delete", async () => {
    const deleted: string[] = [];
    const app = setup(
      `${SCHEMA}; CREATE TABLE c (t_id INTEGER REFERENCES t(id)); INSERT INTO c VALUES (2)`,
      { tables: { t: { hooks: { afterDelete: (pk) => void deleted.push(pk.id) } } } },
    );
    const res = await app.post("/t/_bulk-delete", { pk: ["1", "2", "3"] });
    expect(res.redirect).toContain("flash=error");
    expect(decodeURIComponent(res.redirect!)).toContain("2 rows deleted, 1 failed: FOREIGN KEY");
    expect(deleted).toEqual(["1", "3"]);
  });

  it("does not fire afterDelete for a row that is already gone", async () => {
    let fired = 0;
    const app = setup(SCHEMA, { tables: { t: { hooks: { afterDelete: () => void fired++ } } } });
    const res = await app.post("/t/99/delete");
    expect(res.redirect).toContain("flash=warning");
    expect(fired).toBe(0);
  });
});

/** Mimics D1: integers read as numbers, BLOBs as arrays of bytes, and at most
 *  100 bound parameters, none of them a bigint. */
function likeD1(db: Database): Database {
  const convert = (row: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(row).map(([name, value]) => [
        name,
        typeof value === "bigint" ? Number(value) : value instanceof Uint8Array ? [...value] : value,
      ]),
    );
  return {
    prepare(query) {
      const statement = db.prepare(query);
      const wrapped = {
        bind(...values: unknown[]) {
          if (values.length > 100) throw new Error("too many SQL variables");
          if (values.some((value) => typeof value === "bigint")) throw new Error("bigint bound");
          statement.bind(...values.map((v) => (Array.isArray(v) ? Buffer.from(v) : v)));
          return wrapped;
        },
        all: async <T>() => (await statement.all()).map(convert) as T[],
        first: async <T>() => {
          const row = await statement.first();
          return (row && convert(row)) as T | null;
        },
        run: () => statement.run(),
      };
      return wrapped;
    },
  };
}

/** Runs `change` right before each statement that starts with `keyword`. */
const before = (keyword: string, change: () => void) => (db: Database): Database => ({
  prepare(query) {
    if (query.startsWith(keyword)) change();
    return db.prepare(query);
  },
});

describe.each([
  ["better-sqlite3", (db: Database) => db],
  ["a D1-like driver", likeD1],
])("exact change detection on %s", (_name, driver) => {
  it.each([
    ["REAL", "1e30", "0.0"],
    ["REAL", "1e30", "1.0000000000000002e30"],
    ["REAL", "0.1", "0.10000000000000002"],
    ["REAL", "5e-324", "1e-323"],
    ["", "1", "1.0"],
    ["", "1", "'1'"],
    ["", "'null'", "NULL"],
    ["INTEGER", "9007199254740993", "9007199254740992"],
    ["INTEGER", "9223372036854775807", "9223372036854775806"],
    ["TEXT", "CAST(x'61ff' AS TEXT)", "CAST(x'61fe' AS TEXT)"],
    ["TEXT", "'a' || char(0) || 'b'", "'a' || char(0) || 'c'"],
    ["TEXT", "'a' || char(65533)", "'b' || char(65533)"],
    ["TEXT COLLATE NOCASE", "'a'", "'A'"],
    ["TEXT COLLATE RTRIM", "'a'", "'a '"],
  ])("%s %s does not pass for %s", async (type, original, changed) => {
    let change = () => {};
    const app = setup(
      `CREATE TABLE t (id INTEGER PRIMARY KEY, v ${type}); INSERT INTO t VALUES (1, ${original})`,
      {},
      (db) => before("UPDATE", () => change())(driver(db)),
    );
    const { raw } = app;
    const form = async () => formBody((await app.get("/t/1")).html!, { v: "42" });

    change = () => raw.exec(`UPDATE t SET v = ${changed}`);
    const expected = raw.prepare(`SELECT typeof(v) t, hex(v) h, v IS (${changed}) same FROM t`);
    expect((await app.post("/t/1", await form())).status).toBe(409);
    expect(expected.get()).toMatchObject({ same: 1 });

    change = () => {};
    expect((await app.post("/t/1", await form())).redirect).toContain("row%20updated");
    expect(raw.prepare("SELECT CAST(v AS TEXT) FROM t").pluck().get()).toMatch(/^42/);
  });

  it("notices that a number became text since the form was opened", async () => {
    const app = setup("CREATE TABLE t (id INTEGER PRIMARY KEY, v); INSERT INTO t VALUES (1, 1)", {}, driver);
    const { html } = await app.get("/t/1");
    app.raw.exec("UPDATE t SET v = '1'");
    expect((await app.post("/t/1", formBody(html!, { v: "2" }))).status).toBe(409);
    expect(app.raw.prepare("SELECT typeof(v) FROM t").pluck().get()).toBe("text");
  });

  it("writes a bigint from an action exactly and as an integer", async () => {
    const app = setup(
      "CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER, v); INSERT INTO t (id) VALUES (1)",
      {
        tables: {
          t: {
            actions: {
              big: {
                label: "big",
                handler: async (_pk, ctx) => {
                  await ctx.update({ n: 9007199254740993n, v: -9223372036854775808n });
                  return { success: true };
                },
              },
              huge: {
                label: "huge",
                handler: async (_pk, ctx) => {
                  await ctx.update({ n: 9223372036854775808n });
                  return { success: true };
                },
              },
            },
          },
        },
      },
      driver,
    );
    expect((await app.post("/t/1/_action/big")).redirect).toContain("flash=success");
    expect((await app.post("/t/1/_action/huge")).redirect).toContain("flash=error");
    expect(
      app.raw.prepare("SELECT CAST(n AS TEXT) n, CAST(v AS TEXT) v, typeof(v) t FROM t").get(),
    ).toEqual({ n: "9007199254740993", v: "-9223372036854775808", t: "integer" });
  });

  it("does not confuse neighbouring columns", async () => {
    let change = () => {};
    const app = setup(
      "CREATE TABLE t (id INTEGER PRIMARY KEY, a, b); INSERT INTO t VALUES (1, 'x', 'ty')",
      {},
      (db) => before("UPDATE", () => change())(driver(db)),
    );
    const body = formBody((await app.get("/t/1")).html!, { a: "1", b: "2" });
    change = () => app.raw.exec("UPDATE t SET a = 'xt', b = 'y'");
    expect((await app.post("/t/1", body)).status).toBe(409);
  });

  it("saves 98 changed columns at once", async () => {
    const names = Array.from({ length: 98 }, (_, i) => `c${i}`);
    const app = setup(
      `CREATE TABLE t (id INTEGER PRIMARY KEY, ${names.join(", ")}); INSERT INTO t (id) VALUES (1)`,
      {},
      driver,
    );
    const edits = Object.fromEntries(names.map((name) => [name, "x"]));
    const res = await app.post("/t/1", formBody((await app.get("/t/1")).html!, edits));
    expect(res.redirect).toContain("row%20updated");
    expect(app.raw.prepare("SELECT * FROM t").get()).toEqual({ id: 1, ...edits });
  });
});

it("saves a table at SQLite's column limit", async () => {
  const names = Array.from({ length: 1999 }, (_, i) => `c${i}`);
  const app = setup(`CREATE TABLE t (id INTEGER PRIMARY KEY, ${names.join(", ")}); INSERT INTO t (id) VALUES (1)`);
  const edits = Object.fromEntries(names.map((name) => [name, "x"]));
  const res = await app.post("/t/1", formBody((await app.get("/t/1")).html!, edits));
  expect(res.redirect).toContain("row%20updated");
});

describe("conflicts that appear during the save", () => {
  it("warns about a column that changes before the form is rendered again", async () => {
    let onRender: (() => void) | undefined;
    const app = setup(
      `CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b TEXT); INSERT INTO t VALUES (1, 'a', 'b');
       CREATE TABLE np (a TEXT, b TEXT); INSERT INTO np VALUES ('a', 'b')`,
      {},
      (db) => ({
        prepare(query) {
          if (query.startsWith("SELECT * FROM")) onRender?.();
          return db.prepare(query);
        },
      }),
    );
    for (const [table, url] of [["t", "/t/1"], ["np", "/np/_row/0"]]) {
      onRender = undefined;
      const html = (await app.get(url)).html!;
      app.raw.exec(`UPDATE ${table} SET a = 'theirs'`);
      onRender = () => app.raw.exec(`UPDATE ${table} SET b = 'later'`);
      const res = await app.post(formAction(html), formBody(html, { a: "mine", b: "mine" }));
      expect(res.status).toBe(409);
      expect(unescape(res.html!)).toContain('"a", "b" changed');
      expect(unescape(res.html!)).toContain('now stored: "later"');
    }
  });

  it("keeps the text visible when the column becomes a BLOB", async () => {
    const app = setup("CREATE TABLE t (id INTEGER PRIMARY KEY, a); INSERT INTO t VALUES (1, 'a')");
    const { html } = await app.get("/t/1");
    app.raw.exec("UPDATE t SET a = x'0102'");
    const res = await app.post("/t/1", formBody(html!, { a: "my long text" }));
    expect(res.status).toBe(409);
    expect(res.html).toMatch(/<textarea readonly[^>]*>\nmy long text<\/textarea>/);
    expect(res.html).not.toContain("save again to overwrite");
    expect(formBody(res.html!)).not.toHaveProperty("a");
  });
});

describe("writes the database does not keep", () => {
  const DEFERRED = `
    CREATE TABLE p (id INTEGER PRIMARY KEY);
    INSERT INTO p VALUES (1), (2);
    CREATE TABLE t (id INTEGER PRIMARY KEY, p_id INTEGER REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED);
    INSERT INTO t VALUES (1, 1);
  `;

  it("reports a deferred constraint and fires no hook", async () => {
    const fired: string[] = [];
    const hooks = {
      afterInsert: () => void fired.push("insert"),
      afterUpdate: () => void fired.push("update"),
      afterDelete: () => void fired.push("delete"),
    };
    const app = setup(DEFERRED, {
      tables: {
        p: { hooks },
        t: {
          hooks,
          actions: {
            break: {
              label: "break",
              handler: async (_pk, ctx) => {
                await ctx.update({ p_id: 99 });
                return { success: true };
              },
            },
          },
        },
      },
    });
    const responses = [
      await app.post("/t/1", { p_id: "99" }),
      await app.post("/t/new", { p_id: "99" }),
      await app.post("/t/1/_action/break"),
      await app.post("/p/1/delete"),
      await app.post("/p/_bulk-delete", { pk: ["1"] }),
    ];
    for (const res of responses) {
      expect(decodeURIComponent(res.redirect!)).toMatch(/flash=error.*FOREIGN KEY constraint failed/);
    }
    expect((await app.get(responses[1].redirect!)).html).toContain("FOREIGN KEY constraint failed");
    expect(fired).toEqual([]);
    expect(app.raw.prepare("SELECT p_id FROM t").pluck().all()).toEqual([1]);
    expect(app.raw.prepare("SELECT count(*) FROM p").pluck().get()).toBe(2);
  });

  it("says the database rejected an ignored write", async () => {
    let fired = 0;
    const count = () => void fired++;
    const app = setup(
      `CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT UNIQUE ON CONFLICT IGNORE);
       INSERT INTO t VALUES (1, 'a'), (2, 'b');
       CREATE TRIGGER keep BEFORE DELETE ON t BEGIN SELECT RAISE(IGNORE); END`,
      {
        tables: {
          t: {
            hooks: { afterInsert: count, afterUpdate: count, afterDelete: count },
            actions: {
              dup: {
                label: "dup",
                handler: async (_pk, ctx) => {
                  await ctx.update({ a: "b" });
                  return { success: true };
                },
              },
            },
          },
        },
      },
    );
    const { html } = await app.get("/t/1");
    for (const res of [
      await app.post("/t/1", formBody(html!, { a: "b" })),
      await app.post("/t/1", { a: "b" }),
      await app.post("/t/new", { a: "b" }),
      await app.post("/t/1/_action/dup"),
      await app.post("/t/1/delete"),
      await app.post("/t/_bulk-delete", { pk: ["1"] }),
    ]) {
      expect(decodeURIComponent(res.redirect!)).toMatch(/flash=error.*The database rejected the change/);
    }
    expect(fired).toBe(0);
  });
});

describe("rowids that generated columns shadow", () => {
  it("never uses a generated column as the row's identity", async () => {
    const app = setup(`
      CREATE TABLE t (rowid TEXT, a TEXT, _rowid_ INT AS (1), "_rowid" INT AS (7) STORED);
      INSERT INTO t (rowid, a) VALUES ('x', 'one'), ('x', 'two');
      CREATE TABLE none (rowid TEXT, _rowid_ INT AS (1), OID INT AS (1));
      INSERT INTO none (rowid) VALUES ('x'), ('y');
    `);
    const html = (await app.get("/t/_row/1")).html!;
    await app.post(formAction(html), formBody(html, { a: "TWO" }));
    expect(app.raw.prepare("SELECT a FROM t").pluck().all()).toEqual(["one", "TWO"]);
    await app.post(deleteAction(html));
    expect(app.raw.prepare("SELECT a FROM t").pluck().all()).toEqual(["one"]);

    expect((await app.get("/none/_row/0")).html).toContain("view row");
    expect((await app.post("/none/_row/0/delete?rowid=1")).status).toBe(400);
    expect(app.raw.prepare("SELECT count(*) FROM none").pluck().get()).toBe(2);
  });
});

describe("virtual tables", () => {
  const FTS = "CREATE VIRTUAL TABLE t USING fts5(a, b); INSERT INTO t VALUES ('one', '1'), ('two', '2')";

  it("reports a row that is gone", async () => {
    const { db } = createTestDb(FTS);
    const repo = new TableRepository(db);
    expect(await repo.deleteRow("t", { rowid: "99" })).toBe(false);
    expect(await repo.deleteRow("t", { rowid: "1" })).toBe(true);
    await expect(repo.updateRow("t", { rowid: "1" }, { a: "x" })).rejects.toThrow("not found");
  });

  it("never overwrites a change that happens during the save", async () => {
    const { db, raw } = createTestDb(FTS);
    const repo = new TableRepository(
      before("UPDATE", () => raw.exec("UPDATE t SET a = 'theirs' WHERE rowid = 1"))(db),
    );
    await repo.updateRow("t", { rowid: "1" }, { a: "mine" }, { a: "one" });
    expect(raw.prepare("SELECT a FROM t WHERE rowid = 1").pluck().get()).toBe("theirs");
  });

  it("saves a body without original values", async () => {
    const app = setup(FTS);
    expect((await app.post("/t/_row/0?rowid=1", { a: "x" })).redirect).toContain("row%20updated");
    expect(app.raw.prepare("SELECT a FROM t").pluck().all()).toEqual(["x", "two"]);
  });

  it("returns to the list when the edit changes the row's identifier", async () => {
    const app = setup("CREATE VIRTUAL TABLE t USING rtree(id, x0, x1); INSERT INTO t VALUES (1, 0.5, 2.5)");
    const html = (await app.get("/t/_row/0")).html!;
    const res = await app.post(formAction(html), formBody(html, { id: "2" }));
    expect(res.redirect).toBe("/t?flash=success&msg=row%20updated");
    expect(app.raw.prepare("SELECT id FROM t").pluck().all()).toEqual([2]);
  });

  it("accepts the single precision of an R-Tree", async () => {
    const { db, raw } = createTestDb(
      "CREATE VIRTUAL TABLE t USING rtree(id, x0, x1); INSERT INTO t VALUES (1, 0.5, 2.5)",
    );
    const repo = new TableRepository(db);
    const key = (await repo.getRowAt("t", 0)).rowid!;
    expect(await repo.updateRow("t", { rowid: key }, { x0: "0.1" }, { x0: 0.5 })).toHaveProperty("x0");
    expect(raw.prepare("SELECT x0 FROM t").pluck().get()).toBeCloseTo(0.1);
  });
});

it("keeps a UUID in a numeric column that references a hidden table", async () => {
  const uuid = "0b9f1c1e-2222-4333-8444-555566667777";
  const app = setup(
    `CREATE TABLE owners (id UUID PRIMARY KEY, name TEXT);
     INSERT INTO owners VALUES ('${uuid}', 'secret name');
     CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, owner_id UUID REFERENCES owners(id));
     INSERT INTO t VALUES (1, 'before', '${uuid}')`,
    { tables: { owners: { hidden: true } } },
  );
  const html = (await app.get("/t/1")).html!;
  const input = html.match(/<input[^>]*name="owner_id"[^>]*>/)![0];
  expect(input).toContain('type="text"');
  expect(input).toContain(`value="${uuid}"`);
  await app.post("/t/1", formBody(html, { a: "after" }));
  expect(app.raw.prepare("SELECT a, owner_id FROM t").get()).toEqual({ a: "after", owner_id: uuid });
});

it("TableRepository.updateRow writes a column without an original value unconditionally", async () => {
  const { db } = createTestDb("CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b TEXT); INSERT INTO t VALUES (1, 'a', 'b')");
  const repo = new TableRepository(db);
  expect(await repo.updateRow("t", { id: "1" }, { a: "x", b: "y" }, { a: "a" })).toEqual({ a: "x", b: "y" });
});

describe("exact comparisons", () => {
  it("writes an integer that D1 cannot tell from the stored one", async () => {
    const { db, raw } = createTestDb("CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER); INSERT INTO t VALUES (1, 9007199254740992)");
    const repo = new TableRepository(likeD1(db));
    await repo.updateRow("t", { id: "1" }, { n: "9007199254740993" }, { n: 9007199254740992 });
    expect(raw.prepare("SELECT CAST(n AS TEXT) AS n FROM t").get()).toEqual({ n: "9007199254740993" });
  });

  it("still notices a decimal that became text", async () => {
    const { db } = createTestDb("CREATE TABLE t (id INTEGER PRIMARY KEY, v); INSERT INTO t VALUES (1, '0.5')");
    const repo = new TableRepository(db);
    await expect(repo.updateRow("t", { id: "1" }, { v: "x" }, { v: 0.5 })).rejects.toThrow(ConflictError);
  });

  it("does not report an unchanged virtual table value as rejected", async () => {
    const { db } = createTestDb("CREATE VIRTUAL TABLE t USING fts5(a); INSERT INTO t VALUES ('one')");
    const repo = new TableRepository(db);
    expect(await repo.updateRow("t", { rowid: "1" }, { a: "one" })).toEqual({ a: "one" });
  });
});
