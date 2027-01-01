/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { describe, it, expect } from "vitest";
import { decodeValues, encodeValues } from "../list-query";
import { createTapemark } from "../router";
import { quoteIdentifier as q } from "../sql";
import { createTestDb } from "../test-utils";
import type { TapemarkBaseOptions, TapemarkRequest } from "../types";

const PEOPLE = `
  CREATE TABLE people (
    id INTEGER PRIMARY KEY, name TEXT, city TEXT COLLATE NOCASE, age INTEGER, big INTEGER, photo BLOB
  );
  INSERT INTO people VALUES
    (1, 'Carol', 'Oslo', 30, 9007199254740993, x'01'),
    (2, 'alice', 'Rome', 9, 9007199254740992, NULL),
    (3, 'Bob', NULL, NULL, 1, x'0203'),
    (4, 'dave 100%', 'oslo', 30, 2, NULL),
    (5, '', 'Paris', 100, 3, NULL);
`;

const unescape = (html: string) =>
  html.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

/** An app that is driven through its URLs, as a browser does. */
function setup(schema: string, options: TapemarkBaseOptions = {}) {
  const { db, raw } = createTestDb(schema);
  const queries: string[] = [];
  const core = createTapemark({
    prefix: "/admin",
    ...options,
    db: { prepare: (sql) => (queries.push(sql), db.prepare(sql)) },
  });
  const request = (href: string, overrides: Partial<TapemarkRequest> = {}) => {
    const url = new URL(href, "http://localhost/admin/");
    expect(url.origin).toBe("http://localhost");
    return core.handle({
      method: "GET",
      path: url.pathname.replace(/^\/admin/, ""),
      params: {},
      query: Object.fromEntries(url.searchParams),
      ...overrides,
    });
  };
  const get = async (href: string) => {
    const res = await request(href);
    expect(res.status, href).toBe(200);
    return res.html!;
  };
  const hide = (table: string, column: string) =>
    request(`${table}/_config`, { method: "POST", body: { [`${column}__hidden`]: "1" } });
  return { raw, queries, request, get, hide };
}

/** Text of one column, by position, for each row of the list. */
const cells = (html: string, column = 0) =>
  [...html.matchAll(/<tr><td>.*?<\/tr>/gs)].map(
    ([row]) => unescape([...row.matchAll(/<td>(.*?)<\/td>/gs)][column][1].replace(/<[^>]*>/g, "")),
  );
const rowLinks = (html: string) =>
  [...html.matchAll(/<tr><td><a href="([^"]*)"/g)].map((m) => unescape(m[1]));
/** The link whose text, or the text of its element, contains `text`. */
const linkTo = (html: string, text: string) => {
  const link = [...html.matchAll(/<a [^>]*?href="([^"]*)"[^>]*>(.*?)<\/a>/gs)].find((m) =>
    unescape(m[2].replace(/<[^>]*>/g, "")).includes(text),
  );
  expect(link, text).toBeDefined();
  return unescape(link![1]);
};
/** Value of the first field on a row page. */
const firstField = (html: string) => {
  const field = html.match(/<div class="tm-field">.*?<\/div>/s)?.[0] ?? "";
  return unescape((field.match(/<textarea[^>]*>\n?(.*?)<\/textarea>/s) ?? field.match(/ value="([^"]*)"/))?.[1] ?? "");
};
const chips = (html: string) =>
  [...html.matchAll(/title="remove ([^"]*)"/g)].map((m) => unescape(m[1]));
const hiddenInputs = (html: string, form: RegExp) =>
  Object.fromEntries(
    [...html.match(form)![0].matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)"/g)].map(
      (m) => [unescape(m[1]), unescape(m[2])],
    ),
  );

describe("sort", () => {
  it.each([
    ["sort=name", ["5", "3", "1", "2", "4"]],
    ["sort=name&dir=desc", ["4", "2", "1", "3", "5"]],
    ["sort=age", ["3", "2", "1", "4", "5"]], // NULL first, then ties by key
    ["sort=age&dir=desc", ["5", "4", "1", "2", "3"]],
    ["sort=big&dir=desc", ["1", "2", "5", "4", "3"]],
    ["sort=photo", ["2", "4", "5", "1", "3"]],
  ])("%s", async (query, ids) => {
    const { get } = setup(PEOPLE);
    expect(cells(await get(`people?${query}`))).toEqual(ids);
  });

  it("toggles from the headers, back on page 1 and with the filters kept", async () => {
    const { get } = setup(PEOPLE);
    const start = await get("people?where.age.notnull=1&page=1");
    expect(start).not.toContain("aria-sort");

    const ascending = linkTo(start, "name");
    expect(ascending).toBe("/admin/people?where.age.notnull=1&sort=name");
    const html = await get(ascending);
    expect(html.match(/aria-sort="[^"]*"/g)).toEqual(['aria-sort="ascending"']);

    const descending = linkTo(html.slice(html.indexOf("<table>")), "name");
    expect(descending).toBe("/admin/people?where.age.notnull=1&sort=name&dir=desc");
    const reversed = await get(descending);
    expect(reversed).toContain('aria-sort="descending"');
    expect(linkTo(reversed.slice(reversed.indexOf("<table>")), "name")).toBe(ascending);
  });

  it("walks an index both ways without sorting", async () => {
    const { get, queries, raw } = setup(
      "CREATE TABLE t (k TEXT PRIMARY KEY, a TEXT); CREATE INDEX t_a ON t (a); INSERT INTO t VALUES ('x', 'y')",
    );
    for (const dir of ["asc", "desc"]) {
      await get(`t?sort=a&dir=${dir}`);
      const sql = queries.filter((s) => s.includes("ORDER BY")).at(-1)!;
      const plan = raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(51, 0) as { detail: string }[];
      expect(plan.map((p) => p.detail)).toEqual(["SCAN t USING INDEX t_a"]);
    }
  });
});

describe("filter", () => {
  it.each([
    ["where.name.eq=Bob", ["3"]],
    ["where.name.eq=", ["5"]],
    ["where.city.eq=OSLO", ["1", "4"]], // collation of the column
    ["where.city.ne=Oslo", ["2", "3", "5"]],
    ["where.name.contains=A", ["1", "2", "4"]],
    ["where.name.contains=%25", ["4"]],
    ["where.age.contains=0", ["1", "4", "5"]],
    ["where.age.eq=30.0", ["1", "4"]],
    ["where.age.gt=30", ["5"]],
    ["where.age.gte=30", ["1", "4", "5"]],
    ["where.age.lt=30", ["2"]],
    ["where.age.lte=30", ["1", "2", "4"]],
    ["where.age.null=1", ["3"]],
    ["where.age.notnull=1", ["1", "2", "4", "5"]],
    ["where.big.eq=9007199254740993", ["1"]],
    ["where.big.gt=9007199254740992", ["1"]],
    ["where.photo.notnull=1", ["1", "3"]],
    ["where.age.gte=9&where.age.lt=100&where.city.eq=rome", ["2"]],
  ])("%s", async (query, ids) => {
    const { get } = setup(PEOPLE);
    expect(cells(await get(`people?${query}`))).toEqual(ids);
  });

  it("compares numbers in a column without a declared type", async () => {
    const { get } = setup(`
      CREATE TABLE n (i INTEGER); INSERT INTO n VALUES (4), (5), (10), (9007199254740993);
      CREATE VIEW v AS SELECT i + 0 AS sum, 'n' || i AS label FROM n;
      CREATE TABLE typeless (a); INSERT INTO typeless VALUES (5), ('5'), ('x'), (NULL);
    `);
    expect(cells(await get("v?where.sum.eq=5"))).toEqual(["5"]);
    expect(cells(await get("v?where.sum.gt=5&where.sum.lt=100"))).toEqual(["10"]);
    expect(cells(await get("v?where.sum.eq=9007199254740993"))).toEqual(["9007199254740993"]);
    expect(cells(await get("v?q=N5"))).toEqual(["5"]);
    expect(cells(await get("typeless?where.a.eq=5"))).toEqual(["5", "5"]);
    expect(cells(await get("typeless?where.a.ne=5"))).toEqual(["x", "null"]);
  });

  it("keeps text and numbers apart in an ANY column of a STRICT table", async () => {
    const { get } = setup("CREATE TABLE t (code ANY) STRICT; INSERT INTO t VALUES ('001'), (1), ('1')");
    expect(cells(await get("t?where.code.eq=001"))).toEqual(["001", "1"]);
    expect(cells(await get("t?where.code.eq=1"))).toEqual(["1", "1"]);
    expect(cells(await get("t?where.code.eq=%0B1%20"))).toEqual(["1"]);
    expect(cells(await get("t?where.code.eq=%C2%A01"))).toEqual([]);
  });

  it("does not take a text for a number that SQLite does not read as one", async () => {
    const { get } = setup("CREATE TABLE t (id INTEGER PRIMARY KEY, v NUMERIC); INSERT INTO t VALUES (1, 1), (2, char(160) || '1')");
    expect(cells(await get("t?where.v.eq=1"))).toEqual(["1"]);
    expect(cells(await get("t?where.v.eq=%C2%A01"))).toEqual(["2"]);
  });

  it("turns the submitted form into a canonical URL and keeps the rest", async () => {
    const { request, get } = setup(PEOPLE);
    const html = await get("people?sort=name&dir=desc&q=o&where.age.gte=9");
    const hidden = hiddenInputs(html, /<form [^>]*class="tm-filter-form".*?<\/form>/s);
    expect(hidden).toEqual({
      sort: "name", dir: "desc", q: "o", "where.age.gte": "9", column: "id",
    });

    const submit = (column: string, op: string, value: string) =>
      request("people", { query: { ...hidden, page: "3", column, op, value } });
    const res = await submit("city", "eq", "Oslo & co");
    expect(res.status).toBe(302);
    expect(res.redirect).toBe(
      "/admin/people?sort=name&dir=desc&q=o&where.age.gte=9&where.city.eq=Oslo+%26+co",
    );
    expect(chips(await get(res.redirect!))).toEqual([
      "age ≥ 9", "city = Oslo & co", "sort: name ↓",
    ]);
    expect((await submit("age", "gte", "10")).redirect).toContain("where.age.gte=10");
    expect((await submit("city", "null", "x")).redirect).toMatch(/where\.city\.null=1$/);
    expect((await submit("city", "contains", "")).redirect).not.toContain("city");
    expect((await submit("//evil.example", "eq", "\r\nx: y")).redirect).toMatch(
      /^\/admin\/people\?[\x21-\x7e]*$/,
    );
  });

  it("has a menu in each column header, outside the bulk form", async () => {
    const { get, hide } = setup(PEOPLE);
    await hide("people", "photo");
    const html = await get("people?where.city.notnull=1");
    const triggers = [...html.matchAll(/class="(tm-filter-trigger[^"]*)" popovertarget="([^"]*)" aria-label="filter ([^"]*)"/g)];
    expect(triggers.map((t) => t[3])).toEqual(["id", "name", "city", "age", "big"]);
    expect(triggers.filter((t) => t[1].includes("is-active")).map((t) => t[3])).toEqual(["city"]);

    const afterBulkForm = html.slice(html.indexOf("</form>", html.indexOf('id="tm-bulk-form"')));
    for (const [, , id, name] of triggers) {
      const menu = new RegExp(`<div id="${id}" popover="auto".*?</form>`, "s");
      expect(hiddenInputs(afterBulkForm, menu).column).toBe(name);
    }
  });

  it("keeps the headers when nothing matches", async () => {
    const { get } = setup(PEOPLE);
    const html = await get("people?where.age.gt=1000");
    expect(html).toContain("no matching rows");
    expect(html).toContain('aria-label="filter age"');
  });

  it("matches the start and the end of a text", async () => {
    const { get, request, raw } = setup(PEOPLE);
    raw.prepare("UPDATE people SET name = ? WHERE id = 5").run("50% é😀");
    expect(cells(await get("people?where.name.starts=CA"))).toEqual(["1"]);
    expect(cells(await get("people?where.name.starts=aro"))).toEqual([]);
    expect(cells(await get("people?where.name.ends=100%25"))).toEqual(["4"]);
    expect(cells(await get("people?where.name.ends=E"))).toEqual(["2"]);
    expect(cells(await get(`people?where.name.ends=${encodeURIComponent("é😀")}`))).toEqual(["5"]);
    // Longer than any name.
    expect(cells(await get("people?where.name.ends=xxxxxxxxxxxbob"))).toEqual([]);
    expect(cells(await get("people?where.age.starts=3"))).toEqual(["1", "4"]);
    expect(chips(await get("people?where.name.starts=ca"))).toEqual(["name starts with ca"]);
    for (const op of ["starts", "ends"]) {
      const res = await request("people", { query: { column: "name", op, value: "" } });
      expect(res.redirect).toBe("/admin/people");
    }
  });

  it("matches any of several values, NULL included", async () => {
    const { get, raw } = setup(PEOPLE);
    const list = (values: (string | null)[]) =>
      `people?where.city.in=${encodeURIComponent(encodeValues(values))}`;
    raw.prepare("UPDATE people SET city = ? WHERE id = 5").run("a,b\\");

    expect(cells(await get("people?where.city.in=Oslo,Rome"))).toEqual(["1", "2", "4"]);
    expect(cells(await get(list(["Rome", null])))).toEqual(["2", "3"]);
    expect(cells(await get(list(["a,b\\"])))).toEqual(["5"]);
    expect(cells(await get("people?where.age.in=9,100&where.id.gt=2"))).toEqual(["5"]);
    expect(cells(await get("people?where.big.in=9007199254740993"))).toEqual(["1"]);
    expect(chips(await get(list(["Rome", null, ""])))).toEqual(["city is any of Rome, null, (empty)"]);
    expect(await get("people")).not.toContain('<option value="in"');
  });

  it("reads back any list of values", () => {
    const lists = [["a", "b"], [""], ["", ""], [null], ["\\N", null], ["a,b", "c\\", ","], ["\\", "\n"], ["\\n", "a\r\n\0b"]];
    for (const values of lists) {
      const text = encodeValues(values);
      expect(decodeValues(text)).toEqual(values);
      // Submitting a form would change these.
      expect(text).not.toMatch(/[\r\n\0]/);
    }
    expect(decodeValues("a\\")).toEqual(["a\\"]);
  });

  it("counts each value towards the limit", async () => {
    const { get } = setup(PEOPLE);
    const many = Array.from({ length: 40 }, (_, i) => i).join(",");
    expect(await get(`people?where.id.in=${many}`)).not.toContain("ignored:");
    expect(await get(`people?where.id.in=${many}&where.age.gt=1`)).toContain("where.age.gt (more than 40 values)");
  });

  it("removes one condition or all of them", async () => {
    const { get } = setup(PEOPLE);
    const html = await get("people?q=o&where.city.eq=Oslo&sort=age&dir=desc");
    expect(linkTo(html, "city = Oslo")).toBe("/admin/people?sort=age&dir=desc&q=o");
    expect(linkTo(html, "sort: age")).toBe("/admin/people?q=o&where.city.eq=Oslo");
    expect(unescape(html.match(/href="([^"]*)" aria-label="clear search"/)![1])).toBe("/admin/people?sort=age&dir=desc&where.city.eq=Oslo");
    expect(linkTo(html, "clear all")).toBe("/admin/people");
  });

  it("compares the stored key of a reference and says so", async () => {
    const { get } = setup(`
      CREATE TABLE team (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO team VALUES (7, 'Red'), (8, 'Blue');
      CREATE TABLE player (id INTEGER PRIMARY KEY, team_id INTEGER REFERENCES team);
      INSERT INTO player VALUES (1, 7), (2, 8);
    `);
    const html = await get("player?where.team_id.eq=8");
    expect(cells(html, 1)).toEqual(["Blue"]);
    expect(html).toMatch(/aria-label="value of team_id" placeholder="key"/);
    expect(html).toMatch(/aria-label="value of id" placeholder="value"/);
  });
});

describe("facets", () => {
  /** Label, count and state of each option. */
  const options = (html: string) =>
    [...html.matchAll(/<li>(.*?)<\/li>/gs)].map(([, li]) => [
      unescape(li.match(/tm-facet-value"[^>]*>(.*?)<\/span>(?:<\/span>|<span class="tm-facet-count|<\/label)/s)![1].replace(/<[^>]*>/g, "")),
      li.match(/tm-facet-count">([^<]*)/)?.[1],
      ...(li.includes("checked") ? ["checked"] : []),
    ]);

  it("counts the values of a column within the list", async () => {
    const { get } = setup(PEOPLE);
    expect(options(await get("people/_facet/values?column=city"))).toEqual([
      ["Oslo", "2"], ["null", "1"], ["Paris", "1"], ["Rome", "1"],
    ]);
    expect(options(await get("people/_facet/values?column=city&where.age.gte=30&q=a"))).toEqual([
      ["Oslo", "2"], ["Paris", "1"],
    ]);
    expect(options(await get("people/_facet/values?column=name"))[0]).toEqual(["(empty)", "1"]);
  });

  it("ignores the selection of the column itself, and keeps it ticked", async () => {
    const { get } = setup(PEOPLE);
    const html = await get("people/_facet/values?column=age&where.age.in=9,77&where.age.lt=50&sort=name");
    expect(options(html)).toEqual([
      ["77", undefined, "checked"], ["9", "1", "checked"], ["30", "2"],
    ]);
    expect(hiddenInputs(html, /<form [^>]*class="tm-facets".*?<\/form>/s)).toEqual({
      "where.age.lt": "50", sort: "name", column: "age", op: "in",
    });
  });

  it("applies the ticked values", async () => {
    const { request, get } = setup(PEOPLE);
    const submit = (picks: Record<string, string>) =>
      request("people", { query: { sort: "id", column: "city", op: "in", ...picks } });
    const res = await submit({ "pick.0": "Rome", "pick.3": "\\N" });
    expect(res.redirect).toBe("/admin/people?sort=id&where.city.in=Rome%2C%5CN");
    expect(cells(await get(res.redirect!))).toEqual(["2", "3"]);
    expect((await submit({})).redirect).toBe("/admin/people?sort=id");
    const replaced = await submit({ "where.city.in": "Oslo", "pick.0": "Rome" });
    expect(replaced.redirect).toBe("/admin/people?sort=id&where.city.in=Rome");
    expect((await submit({ "where.city.in": "Oslo" })).redirect).toBe("/admin/people?sort=id");
    expect((await submit({ "pick.0": "" })).redirect).toBe("/admin/people?sort=id&where.city.in=");
  });

  it("applies the values that fit when too many are ticked", async () => {
    const { request, get } = setup(PEOPLE);
    const picks = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`pick.${i}`, `v${i}`]));
    const submit = async (count: number) => {
      const res = await request("people", {
        query: { "where.age.gt": "1", column: "city", op: "in", ...picks(count) },
      });
      return get(res.redirect!);
    };
    expect(await submit(39)).not.toContain("selected values");
    const html = await submit(40);
    expect(html).toContain("applied 39 of 40 selected values");
    expect(chips(html)[1]).toMatch(/v38$/);
  });

  it("round-trips every option through the form", async () => {
    const { request, get } = setup(`
      CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT, count, real REAL);
      INSERT INTO t VALUES (1, 'a,b', 5, 0.1), (2, 'c\\', 'x', 2), (3, '\\N', 1.5, NULL), (4, '<b>&"', NULL, 1e21);
    `);
    for (const column of ["value", "count", "real"]) {
      const html = await get(`t/_facet/values?column=${column}`);
      const picks = [...html.matchAll(/name="(pick\.\d+)" value="([^"]*)"/g)];
      expect(picks).toHaveLength(4);
      for (const [, name, token] of picks) {
        const res = await request("t", { query: { column, op: "in", [name]: unescape(token) } });
        expect(cells(await get(res.redirect!)), `${column} ${token}`).toHaveLength(1);
      }
    }
  });

  it("counts what the filter matches when a column mixes types", async () => {
    const { get } = setup(`
      CREATE TABLE t (id INTEGER PRIMARY KEY, a);
      INSERT INTO t (a) VALUES (1), ('1'), ('x'), (9007199254740993);
    `);
    const html = await get("t/_facet/values?column=a");
    expect(options(html).sort()).toEqual([["1", "2"], ["9007199254740993", "1"], ["x", "1"]]);
    expect(cells(await get("t?where.a.in=1"))).toHaveLength(2);
  });

  it("keeps large integers exact with a driver that rounds them", async () => {
    const { get, queries, raw } = setup(PEOPLE);
    await get("people/_facet/values?column=big");
    const sql = queries.find((q) => q.includes("GROUP BY"))!;
    // Unlike the adapter, a plain statement returns JavaScript numbers.
    const values = raw.prepare(sql).all(10).map((row) => (row as { value: unknown }).value);
    expect(values).toContain("9007199254740993");
    expect(values).toContain(1);
  });

  it("leaves a row whose key is _facet reachable", async () => {
    const { get } = setup("CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT); INSERT INTO t VALUES ('_facet', 'here')");
    expect(await get("t/_facet")).toMatch(/<textarea[^>]*>\s*here</);
  });

  it("leaves out BLOBs and long texts, and says when there are more values", async () => {
    const { get, raw } = setup("CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT, photo BLOB)");
    raw.prepare("INSERT INTO t VALUES (1, ?, x'01'), (2, 'short', NULL)").run("x".repeat(201));
    expect(options(await get("t/_facet/values?column=body"))).toEqual([["short", "1"]]);
    expect(options(await get("t/_facet/values?column=photo"))).toEqual([["null", "1"]]);
    const insert = raw.prepare("INSERT INTO t (body) VALUES (?)");
    for (let i = 0; i < 50; i++) insert.run(`v${i}`);
    const html = await get("t/_facet/values?column=body");
    expect(options(html)).toHaveLength(40);
    expect(html).toContain("40 most common");
  });

  it("works on a view, and not on a hidden or unknown column", async () => {
    const { get, request, hide } = setup(`${PEOPLE} CREATE VIEW v AS SELECT lower(city) AS c FROM people;`);
    expect(options(await get("v/_facet/values?column=c"))[0]).toEqual(["oslo", "2"]);
    await hide("people", "city");
    for (const column of ["city", "nope"]) {
      const res = await request(`people/_facet/values?column=${column}`);
      expect(res.status).toBe(404);
      expect(res.html).not.toContain("Oslo");
    }
  });

  const TEAMS = `
    PRAGMA foreign_keys = OFF;
    CREATE TABLE team (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO team VALUES (7, 'Red'), (8, 'Blue');
    CREATE TABLE player (id INTEGER PRIMARY KEY, team_id INTEGER REFERENCES team);
    INSERT INTO player VALUES (1, 7), (2, 8), (3, 8), (4, NULL), (5, 99);
  `;

  it("shows the labels of referenced rows, and filters by their keys", async () => {
    const { get } = setup(TEAMS);
    const html = await get("player/_facet/values?column=team_id&where.team_id.in=7&where.id.gt=1");
    expect(options(html)).toEqual([
      ["Red", undefined, "checked"], ["Blue", "2"], ["null", "1"], ["99", "1"],
    ]);
    expect(html).toContain('value="8"');
    // No listed row holds key 7, so only the filter asks for its label.
    expect(chips(await get("player?where.team_id.in=7,99,%5CN&where.id.gt=1"))[0]).toBe(
      "team_id is any of Red, 99, null",
    );
    expect(chips(await get("player?where.team_id.eq=8&where.team_id.gt=7"))).toEqual([
      "team_id = Blue", "team_id > 7",
    ]);
  });

  it("resolves labels when a column has the name of an object property", async () => {
    const { get } = setup(`
      CREATE TABLE team (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO team VALUES (7, 'Red');
      CREATE TABLE t (id INTEGER PRIMARY KEY, constructor INTEGER REFERENCES team); INSERT INTO t VALUES (1, 7);
    `);
    expect(cells(await get("t?where.id.eq=1"), 1)).toEqual(["Red"]);
  });

  it("labels filter keys by the type of the column, whatever rows are listed", async () => {
    const schema = (type: string) => `
      PRAGMA foreign_keys = OFF;
      CREATE TABLE team (id PRIMARY KEY, name TEXT);
      INSERT INTO team VALUES (7, 'Red'), ('7', 'Blue'), ('8', 'Green');
      CREATE TABLE t (id INTEGER PRIMARY KEY, team_id ${type} REFERENCES team);
      INSERT INTO t VALUES (1, 7), (2, NULL), (3, 9), (4, '8');
    `;
    const filters = ["eq=7", "ne=7", "in=7", "eq=7&where.id.gt=1", "in=7&where.id.gt=99"];
    for (const [type, label] of [["", "Red"], ["INTEGER", "Red"], ["NUMERIC", "Red"], ["TEXT", "Blue"]]) {
      const { get } = setup(schema(type));
      for (const filter of filters) {
        expect(chips(await get(`t?where.team_id.${filter}`))[0], `${type} ${filter}`).toMatch(new RegExp(` ${label}$`));
      }
      const menu = options(await get("t/_facet/values?column=team_id&where.team_id.in=7&where.id.gt=1"));
      expect(menu[0], type).toEqual([label, undefined, "checked"]);
      expect(cells(await get("t?where.team_id.eq=7"), 1)).toEqual([label]);
    }
    const numbers = setup(`
      CREATE TABLE team (id TEXT PRIMARY KEY, name TEXT); INSERT INTO team VALUES ('7', 'Red');
      CREATE TABLE t (id INTEGER PRIMARY KEY, team_id INTEGER REFERENCES team); INSERT INTO t VALUES (1, 7), (2, NULL);
    `);
    expect(chips(await numbers.get("t?where.team_id.ne=7"))).toEqual(["team_id ≠ Red"]);
    // Without a number 8, the text is meant.
    const { get } = setup(schema(""));
    expect(chips(await get("t?where.team_id.eq=8"))).toEqual(["team_id = Green"]);
  });

  it("shows keys when the referenced table is hidden", async () => {
    const { get } = setup(TEAMS, { tables: { team: { hidden: true } } });
    expect(options(await get("player/_facet/values?column=team_id"))[0]).toEqual(["8", "2"]);
    expect(chips(await get("player?where.team_id.eq=8"))).toEqual(["team_id = 8"]);
  });

  it("looks up labels within the limits of D1", async () => {
    const { get, queries, raw } = setup(TEAMS);
    raw.exec(`WITH RECURSIVE n(i) AS (SELECT 100 UNION ALL SELECT i + 1 FROM n WHERE i < 199)
      INSERT INTO team SELECT i, 't' || i FROM n;
      INSERT INTO player (team_id) SELECT id FROM team WHERE id >= 100;`);
    const keys = Array.from({ length: 40 }, (_, i) => 160 + i).join(",");
    queries.length = 0;
    await get(`player/_facet/values?column=team_id&where.team_id.in=${keys}`);
    await get(`player?where.team_id.in=${keys}`);
    for (const sql of queries) expect((sql.match(/\?/g) ?? []).length).toBeLessThanOrEqual(100);
  });

  it("can be turned off for a table", async () => {
    const { get, request, queries } = setup(`${PEOPLE} CREATE TABLE other (id INTEGER PRIMARY KEY); INSERT INTO other VALUES (1);`, {
      tables: { People: { facets: false } },
    });
    const html = await get("people?where.city.in=Oslo");
    expect(html).not.toContain("tm-facets");
    expect(html).toContain('class="tm-filter-form"');
    expect(cells(html)).toEqual(["1", "4"]);
    expect((await request("people/_facet/values?column=city")).status).toBe(404);
    expect(queries.some((sql) => sql.includes("GROUP BY"))).toBe(false);
    expect(await get("other")).toContain("<tm-facets>");
  });

  it("is linked from each filter menu, and costs the list no query", async () => {
    const { get, queries } = setup(PEOPLE);
    const html = await get("people?where.age.gt=1");
    expect(queries.some((sql) => sql.includes("GROUP BY"))).toBe(false);
    const href = html.match(/<tm-facets><a href="([^"]*column=city)"/)![1];
    expect(options(await get(unescape(href)))[0]).toEqual(["Oslo", "2"]);
  });
});

describe("search", () => {
  it("covers the text columns, and only within one column", async () => {
    const { get } = setup(PEOPLE);
    expect(cells(await get("people?q=OSLO"))).toEqual(["1", "4"]);
    expect(cells(await get("people?q=0%25"))).toEqual(["4"]);
    expect(cells(await get("people?q=30"))).toEqual([]);
    expect(cells(await get("people?q=carolo"))).toEqual([]);
    expect(await get("people?q=zzz")).toContain("no matching rows");
    expect(chips(await get("people?q="))).toEqual([]);
  });

  it("stays within the limits of D1 on a wide table", async () => {
    const names = Array.from({ length: 99 }, (_, i) => `c${i}`);
    const { get, queries, raw } = setup(`
      CREATE TABLE wide (id INTEGER PRIMARY KEY, ${names.map((n) => `${n} TEXT`).join(", ")});
      INSERT INTO wide (id, c98) VALUES (1, 'needle'), (2, 'hay');
    `);
    const filters = names.map((n) => `where.${n}.ne=x`).join("&");
    const html = await get(`wide?q=NEEDLE&${filters}`);
    expect(cells(html)).toEqual(["1"]);
    expect(chips(html)).toHaveLength(40);
    expect(html).toContain("where.c40.ne (more than 40 values)");

    const sql = queries.find((s) => s.includes("instr("))!;
    expect(sql.match(/\?/g)!.length).toBeLessThanOrEqual(100);
    expect(raw.prepare(sql.replaceAll("?", "'x'").replace(/LIMIT.*/, "LIMIT 1")).all()).toBeDefined();
    let depth = 0;
    let deepest = 0;
    for (const c of sql) {
      if (c === "(") deepest = Math.max(deepest, ++depth);
      if (c === ")") depth--;
    }
    expect(deepest).toBeLessThan(20);
  });

  it("is absent where nothing holds text", async () => {
    const { get } = setup("CREATE TABLE n (id INTEGER PRIMARY KEY); INSERT INTO n VALUES (1)");
    const html = await get("n?q=1");
    expect(html).not.toContain('type="search"');
    expect(html).toContain("ignored: q=1 (no text column)");
    expect(cells(html)).toEqual(["1"]);
  });
});

describe("invalid parameters", () => {
  it.each([
    "sort=nope", "where.nope.eq=1", "where.name.like=1", "where.name.constructor=1", "where.name=1",
    "where.=1", "where..eq=1", "column=nope&op=eq&value=1", "column=name", "where.__proto__.eq=1", "q=b%00s",
  ])("%s", async (query) => {
    const { request, get } = setup(PEOPLE);
    const first = await request(`people?${query}`);
    const html = await get(first.redirect ?? `people?${query}`);
    expect(html).toContain("⚠ ignored: ");
    expect(cells(html)).toHaveLength(5);
  });

  it("treats a hidden column as unknown", async () => {
    const { get, hide } = setup(PEOPLE);
    await hide("people", "city");
    for (const query of ["sort=city", "where.city.eq=Oslo", "where.city.null=1"]) {
      const html = await get(`people?${query}`);
      expect(cells(html)).toEqual(["1", "2", "3", "4", "5"]);
      expect(html.replaceAll("city", "nope")).toBe(
        (await get(`people?${query.replace("city", "nope")}`)),
      );
    }
    expect(cells(await get("people?q=oslo"))).toEqual([]);
    expect(await get("people")).not.toContain("city");
  });
});

describe("pagination", () => {
  const MANY = `
    CREATE TABLE n (id INTEGER PRIMARY KEY, parity TEXT);
    WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 240)
      INSERT INTO n SELECT i, iif(i % 2, 'odd', 'even') FROM s;
  `;

  it("keeps the list and counts its rows", async () => {
    const { get } = setup(MANY);
    const first = await get("n?where.parity.eq=odd&sort=parity&dir=desc");
    expect(first).toContain("(120)");
    const next = linkTo(first, "next");
    expect(next).toBe("/admin/n?sort=parity&dir=desc&where.parity.eq=odd&page=2");
    const second = await get(next);
    const third = await get(linkTo(second, "next"));
    const ids = [first, second, third].flatMap((html) => cells(html)).map(Number);
    expect(ids).toEqual(Array.from({ length: 120 }, (_, i) => 239 - 2 * i));
  });

  it("adds no query to a list, sorted or not", async () => {
    const { get, queries } = setup(MANY);
    const run = async (href: string) => {
      queries.length = 0;
      await get(href);
      return [...queries];
    };
    await run("n");
    const plain = await run("n");
    expect(plain).toContain('SELECT * FROM "n" LIMIT ? OFFSET ?');
    expect(await run("n?sort=parity")).toHaveLength(plain.length);
  });
});

describe("row links open the row that was clicked", () => {
  const VALUES = "('m', 3), ('b', 1), ('z', 2), ('a', 1), ('k', 1)";
  const TABLES = `
    CREATE TABLE keyless (name TEXT, rank INTEGER); INSERT INTO keyless VALUES ${VALUES};
    CREATE TABLE shadowed (name TEXT, rank INTEGER, rowid, oid, _rowid_);
    INSERT INTO shadowed (name, rank) VALUES ${VALUES};
    CREATE TABLE norowid (name TEXT PRIMARY KEY, rank INTEGER) WITHOUT ROWID; INSERT INTO norowid VALUES ${VALUES};
    CREATE VIEW seen AS SELECT name, rank FROM keyless;
  `;
  const QUERIES = ["", "sort=name", "sort=rank&dir=desc", "where.rank.lte=2", "q=z", "sort=rank&where.name.ne=b"];

  it.each(
    ["keyless", "shadowed", "norowid", "seen"].flatMap((t) => QUERIES.map((query) => [t, query])),
  )("%s?%s", async (table, query) => {
    const { get } = setup(TABLES);
    const html = await get(`${table}?${query}`);
    const names = cells(html);
    expect(names.length).toBeGreaterThan(0);
    for (const [i, href] of rowLinks(html).entries()) {
      const row = await get(href);
      expect(firstField(row), href).toBe(names[i]);
    }
  });

  it("in a view whose rows differ only by case", async () => {
    const { get } = setup(`
      CREATE TABLE t (a INTEGER, c TEXT COLLATE NOCASE);
      CREATE INDEX t_a ON t (a DESC);
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 39)
        INSERT INTO t SELECT i % 2, CASE WHEN i % 3 THEN 'y' ELSE 'Y' END FROM n;
      CREATE VIEW v AS SELECT c, a FROM t;
    `);
    for (const query of ["sort=a", "sort=a&dir=desc", "sort=c"]) {
      const html = await get(`v?${query}`);
      const names = cells(html);
      for (const [i, link] of rowLinks(html).entries()) {
        expect(firstField(await get(link)), link).toBe(names[i]);
      }
    }
  });

  it.each([100, 2000])("in a view of %i columns, the most D1 or SQLite allows", async (count) => {
    const names = Array.from({ length: count }, (_, i) => `c${i}`);
    const row = (last: string) => `(${names.map((_, i) => (i === count - 1 ? `'${last}'` : "'x'"))})`;
    const { get } = setup(`
      CREATE TABLE t (${names}); INSERT INTO t VALUES ${row("b")}, ${row("a")};
      CREATE VIEW v AS SELECT * FROM t;
    `);
    expect(cells(await get("v?sort=c0"), count - 1)).toEqual(["a", "b"]);
  });

  it("beyond the first page of a view with ties", async () => {
    const { get } = setup(`
      CREATE TABLE n (id INTEGER PRIMARY KEY, parity TEXT);
      WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 120)
        INSERT INTO n SELECT i, iif(i % 2, 'odd', 'even') FROM s;
      CREATE VIEW v AS SELECT parity, id || '!' AS label FROM n;
    `);
    const html = await get("v?sort=parity&page=2");
    const labels = cells(html, 1);
    for (const i of [0, 20, 49]) expect(await get(rowLinks(html)[i])).toContain(labels[i]);
  });

  it("edits and deletes that row, even after other rows moved", async () => {
    const { get, request, raw } = setup(TABLES);
    const [first, second] = rowLinks(await get("keyless?sort=name"));
    raw.exec("INSERT INTO keyless VALUES ('0', 0); DELETE FROM keyless WHERE name = 'm'");

    const action = (html: string, pattern: RegExp) =>
      unescape([...html.matchAll(/action="([^"]*)"/g)].map((m) => m[1]).find((a) => pattern.test(a))!);
    const edited = await request(action(await get(first), /\/_row\/0\?/), {
      method: "POST", body: { name: "a", rank: "42" },
    });
    expect(edited.redirect).toContain("flash=success");
    await request(action(await get(second), /delete/), { method: "POST" });

    expect(raw.prepare("SELECT name, rank FROM keyless ORDER BY name").raw().all()).toEqual([
      ["0", 0], ["a", 42], ["k", 1], ["z", 2],
    ]);
  });

  it("applies the list to a write that carries no rowid", async () => {
    const { request, raw } = setup(TABLES);
    await request("keyless/_row/0/delete?sort=name", { method: "POST" });
    expect(raw.prepare("SELECT name FROM keyless").pluck().all()).toEqual(["m", "b", "z", "k"]);
  });

  it("agrees with the list when an index covers the table", async () => {
    const { get, request, raw } = setup(`
      CREATE TABLE t (id INTEGER, a TEXT); CREATE INDEX t_all ON t (a, id);
      INSERT INTO t VALUES (3, 'x'), (1, 'z'), (2, 'y');
    `);
    for (const query of ["", "sort=id", "where.a.gte=y"]) {
      const names = cells(await get(`t?${query}`));
      for (const [i, name] of names.entries()) {
        expect(firstField(await get(`t/_row/${i}?${query}`))).toBe(name);
      }
    }
    await request("t/_row/0/delete?sort=id", { method: "POST" });
    expect(raw.prepare("SELECT id FROM t ORDER BY id").pluck().all()).toEqual([2, 3]);
  });

  it.each([100, 2000])("lists a table with %i columns, the most D1 or SQLite allows", async (count) => {
    const names = Array.from({ length: count }, (_, i) => `c${i} INTEGER`);
    const { get } = setup(`CREATE TABLE t (${names}); INSERT INTO t (c0) VALUES (2), (1)`);
    const [first] = rowLinks(await get("t?sort=c0"));
    expect(first).toBe("/admin/t/_row/0?sort=c0");
    expect(await get(first)).toContain('action="/admin/t/_row/0?rowid=2"');
  });

  it.each([100, 2000])("opens the row that was clicked in an indexed table with %i columns", async (count) => {
    const names = Array.from({ length: count }, (_, i) => `c${i} INTEGER`);
    const { get } = setup(`CREATE TABLE t (${names}); CREATE INDEX i ON t(c0); INSERT INTO t (c0) VALUES (2), (1), (3)`);
    for (const list of ["t", "t?where.c0.gt=0", "t?sort=c0&dir=desc"]) {
      const html = await get(list);
      const opened = await Promise.all(rowLinks(html).map(async (href) => firstField(await get(href))));
      expect(opened).toEqual(cells(html));
    }
  });
});

describe("writes return to the same list", () => {
  const options: TapemarkBaseOptions = {
    tables: { people: { actions: { ping: {
      label: "ping", display: { list: true }, handler: () => ({ success: true, message: "pong" }),
    } } } },
  };
  const LIST = "people?sort=name&dir=desc&q=o&where.city.ne=a%26b";

  it("after a bulk delete", async () => {
    const { get, request, raw } = setup(PEOPLE, options);
    const body = hiddenInputs(await get(LIST), /<form [^>]*id="tm-bulk-form".*?<\/form>/s);
    const res = await request("people/_bulk-delete", { method: "POST", body: { ...body, page: "2", pk: ["1"] } });
    expect(res.redirect).toBe(
      "/admin/people?sort=name&dir=desc&q=o&where.city.ne=a%26b&page=2&flash=success&msg=1%20row%20deleted",
    );
    expect(raw.prepare("SELECT count(*) FROM people").pluck().get()).toBe(4);
  });

  it("after a row action", async () => {
    const { get, request } = setup(PEOPLE, options);
    const body = hiddenInputs(await get(LIST), /<form [^>]*id="tm-act-0-ping".*?<\/form>/s);
    const res = await request("people/1/_action/ping", { method: "POST", body });
    expect(res.redirect).toBe(
      "/admin/people?sort=name&dir=desc&q=o&where.city.ne=a%26b&flash=success&msg=pong",
    );
  });

  it("without leaving the site", async () => {
    const { request } = setup(PEOPLE, options);
    const body = { _back: "table", pk: [], sort: "//evil.example", q: "\r\nlocation: x", next: "//evil.example", page: "//x" };
    for (const path of ["people/_bulk-delete", "people/1/_action/ping"]) {
      const { redirect } = await request(path, { method: "POST", body });
      expect(redirect).toMatch(/^\/admin\/people\?sort=%2F%2Fevil.example&q=%0D%0Alocation%3A\+x&flash=/);
    }
  });
});

describe("odd names", () => {
  it.each([
    "sort", "page", "where", "q", "rowid", "two words", "a.b", "a.b.eq", "a/b", "it's", 'say "hi"',
    "100%", "%41", "été", "数据", "a&b=c", "a+b", "a?#b", "x\"; DROP TABLE t;--", "constructor", "",
  ])("%s", async (name) => {
    const { get, request } = setup(`
      CREATE TABLE ${q(`${name} t`)} (${q(name)} TEXT, other TEXT);
      INSERT INTO ${q(`${name} t`)} VALUES ('b', '1'), ('a', '2'), ('c', NULL);
    `);
    const table = encodeURIComponent(`${name} t`);
    const list = await get(table);
    const sortHref = unescape(list.match(/<th[^>]*><a href="([^"]*)"/)![1]);
    const sorted = await get(sortHref);
    expect(cells(sorted)).toEqual(["a", "b", "c"]);
    expect(firstField(await get(rowLinks(sorted)[0]))).toBe("a");

    const { redirect } = await request(sortHref, {
      query: { sort: name, column: name, op: "gte", value: "b" },
    });
    const filtered = await get(redirect!);
    expect(cells(filtered)).toEqual(["b", "c"]);
    expect(filtered).not.toContain("ignored");
    expect(cells(await get(`${table}?q=B`))).toEqual(["b"]);
  });
});
