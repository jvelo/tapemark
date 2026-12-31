/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { describe, it, expect } from "vitest";
import { ConfigStore } from "../config";
import { createTapemark } from "../router";
import { createTestDb } from "../test-utils";
import type { TableConfig, TableOptions, TapemarkRequest } from "../types";

const SCHEMA = `
  CREATE TABLE secret (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE authors (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE posts (
    id INTEGER PRIMARY KEY,
    owner_id INTEGER REFERENCES SECRET(id),
    author_id INTEGER REFERENCES authors(id)
  );
  CREATE TABLE memberships (owner_id INTEGER REFERENCES secret(id));
  INSERT INTO secret VALUES (7, 'classified');
  INSERT INTO authors VALUES (3, 'Alice');
  INSERT INTO posts VALUES (1, 7, 3);
  INSERT INTO memberships VALUES (7);
`;

async function setup(
  tables: Record<string, TableOptions>,
  config?: Record<string, TableConfig>,
  prefix = "",
) {
  const { db } = createTestDb(SCHEMA);
  const core = createTapemark({ db, tables, prefix });
  const request = (path: string, overrides: Partial<TapemarkRequest> = {}) =>
    core.handle({ method: "GET", path, params: {}, query: {}, ...overrides });
  await request("/"); // creates the config table
  for (const [table, value] of Object.entries(config ?? {})) {
    await new ConfigStore(db).setTableConfig(table, value);
  }
  return { request, db };
}

const PAGES = ["/posts", "/posts/1", "/posts/new", "/memberships", "/memberships/_row/0"];

describe("foreign keys to a hidden table", () => {
  const explicit: TableConfig = {
    columns: { owner_id: { display: "reference", options: { table: "secret", labelColumn: "name" } } },
  };

  it.each([
    ["auto-detected", undefined],
    ["configured", { posts: explicit, memberships: explicit }],
  ])("reveal nothing on any page (%s reference)", async (_label, config) => {
    const { request } = await setup({ secret: { hidden: true } }, config);
    for (const path of PAGES) {
      const res = await request(path);
      expect(res.status, path).toBe(200);
      expect(res.html, path).not.toMatch(/secret|classified/i);
    }
  });

  it("show the raw value on lists and a plain input on forms", async () => {
    const { request } = await setup({ secret: { hidden: true } });

    expect((await request("/posts")).html).toContain('<a href="/posts/1">7</a>');
    expect((await request("/posts/1")).html).toMatch(/<input id="f-owner_id"[^>]*type="number" value="7"/);
  });

  it("leave references to visible tables intact", async () => {
    const { request } = await setup({ secret: { hidden: true } });

    expect((await request("/posts")).html).toContain('href="/authors/3" class="tm-cell-ref">Alice</a>');
    expect((await request("/posts/1")).html).toContain('data-table="authors"');
  });

  it("apply to a reference display without a foreign key", async () => {
    const { request } = await setup({ secret: { hidden: true } }, {
      authors: { columns: { id: { display: "reference", options: { table: "secret" } } } },
    });

    expect((await request("/authors")).html).not.toContain("secret");
  });
});

describe("configured reference targets", () => {
  const targets = ["secret", "/secret", "Secret/", "%73ecret", "/admin/secret", "/admin/SECRET/", "../admin/secret"];

  it.each(targets)("%s reveal nothing when they lead to a hidden table", async (target) => {
    const { request } = await setup({ secret: { hidden: true } }, {
      authors: { columns: { name: { display: "reference", options: { table: target } } } },
    }, "/admin");

    for (const path of ["/authors", "/authors/3", "/authors/new", "/authors/_config"]) {
      expect((await request(path)).html, path).not.toMatch(/secret|%73ecret/i);
    }
  });

  it("stay when only the mount prefix matches a hidden table", async () => {
    const { request } = await setup({ secret: { hidden: true } }, {
      authors: { columns: { name: { display: "reference", options: { table: "/secret/posts" } } } },
    }, "/secret");

    expect((await request("/authors")).html).toContain('href="/secret/posts/Alice"');
  });
});

describe("config page of a table that references a hidden one", () => {
  const stored: TableConfig = {
    columns: {
      owner_id: { display: "reference", label: "owner", options: { table: "secret", labelColumn: "classified" } },
    },
  };

  async function save(body: Record<string, string>) {
    const { request, db } = await setup({ secret: { hidden: true } }, { posts: stored });
    const res = await request("/posts/_config", { method: "POST", body });
    expect(res.status).toBe(302);
    return (await new ConfigStore(db).getTableConfig("posts")).columns;
  }

  it("names neither the table nor its label column", async () => {
    const { request } = await setup({ secret: { hidden: true } }, { posts: stored });
    const { html } = await request("/posts/_config");
    expect(html).not.toMatch(/secret|classified/);
    expect(html).toContain('value="owner"');
  });

  it.each([
    ["blank", { owner_id__opt__table: "", owner_id__opt__labelColumn: "" }],
    ["absent", {}],
  ])("keeps the stored options when the form sends them %s", async (_label, options) => {
    const columns = await save({
      owner_id__display: "reference", owner_id__label: "owner", author_id__label: "writer", ...options,
    });
    expect(columns).toEqual({ ...stored.columns, author_id: { label: "writer" } });
  });

  it("applies a new target without the old label column", async () => {
    const columns = await save({ owner_id__display: "reference", owner_id__opt__table: "authors" });
    expect(columns?.owner_id.options).toEqual({ table: "authors" });
  });

  it("drops the options when the display changes", async () => {
    expect(await save({ owner_id__display: "text" })).toBeUndefined();
  });
});

it("tolerates null column settings in a stored config", async () => {
  const config = { posts: { columns: { owner_id: null } } } as unknown as Record<string, TableConfig>;
  const { request } = await setup({}, config);
  for (const path of ["/posts", "/posts/1", "/posts/new", "/posts/_config"]) {
    expect((await request(path)).status, path).toBe(200);
  }
});

describe("table option names", () => {
  it.each(["secret", "SECRET", "Secret"])("hide the table when spelled %s", async (name) => {
    const { request } = await setup({ [name]: { hidden: true } });

    expect((await request("/")).html).not.toContain("secret");
    for (const path of ["/secret", "/Secret", "/SECRET/_lookup", "/secret/7", "/%73ecret"]) {
      expect((await request(path)).status, path).toBe(404);
    }
    expect((await request("/posts")).html).not.toContain("classified");
  });

  it("enforce readonly when spelled differently", async () => {
    const { request, db } = await setup({ SECRET: { readonly: true } });

    const res = await request("/secret/7", { method: "POST", body: { name: "changed" } });

    expect(res.status).toBe(403);
    expect(await db.prepare("SELECT name FROM secret").first()).toEqual({ name: "classified" });
  });

  it("reject two spellings of the same table", () => {
    const { db } = createTestDb(SCHEMA);
    expect(() => createTapemark({ db, tables: { secret: { hidden: true }, Secret: {} } }))
      .toThrow(/case-insensitive/);
  });
});
