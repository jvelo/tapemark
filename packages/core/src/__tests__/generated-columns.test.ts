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
import { SchemaIntrospector } from "../schema";
import { createTestDb } from "../test-utils";
import type { RowPatch, TapemarkRequest } from "../types";

const SCHEMA = `
  CREATE TABLE invoices (
    id INTEGER PRIMARY KEY,
    subtotal REAL NOT NULL,
    doubled REAL GENERATED ALWAYS AS (subtotal * 2) VIRTUAL NOT NULL,
    label TEXT AS ('no ' || id) STORED,
    raw BLOB AS (CAST(id AS BLOB)),
    missing TEXT AS (NULL)
  );
  INSERT INTO invoices (id, subtotal) VALUES (1, 21);
`;

function setup() {
  const { db, raw } = createTestDb(SCHEMA);
  const patches: RowPatch[] = [];
  const core = createTapemark({
    db,
    tables: { invoices: { hooks: { afterUpdate: (_pk, patch) => void patches.push(patch) } } },
  });
  const request = (path: string, body?: TapemarkRequest["body"]) =>
    core.handle({ method: body ? "POST" : "GET", path, params: {}, query: {}, body });
  const row = (id: number) => raw.prepare("SELECT subtotal, doubled, label FROM invoices WHERE id = ?").get(id);
  return { db, request, row, patches };
}

const GENERATED = ["doubled", "label", "raw", "missing"];

describe("generated columns", () => {
  it("are part of the schema", async () => {
    const { columns } = await new SchemaIntrospector(setup().db).getTable("invoices");
    expect(columns.filter((c) => c.isGenerated).map((c) => c.name)).toEqual(GENERATED);
    expect(columns.find((c) => c.name === "doubled")).toMatchObject({ rawType: "REAL", affinity: "real" });
  });

  it("show in the list", async () => {
    const html = (await setup().request("/invoices")).html!;
    expect(html).toContain(">doubled</a></th>");
    expect(html).toContain(">42</a>");
    expect(html).toContain(">no 1</a>");
  });

  it("are absent from the create form", async () => {
    const { request } = setup();
    const html = (await request("/invoices/new")).html!;
    expect(html).toContain('name="subtotal"');
    for (const name of GENERATED) expect(html).not.toContain(`f-${name}`);
  });

  it("are read-only text in the edit form", async () => {
    const html = (await setup().request("/invoices/1")).html!;
    expect(html).toContain('<label>doubled</label><span class="tm-field-value">42</span>');
    expect(html).toContain("BLOB · 1 byte");
    expect(html).toMatch(/<label>missing<\/label><span class="tm-cell-null">null/);
    expect(html.match(/· generated/g)).toHaveLength(4);
    const originals = html.match(/name="_original" value="([^"]*)"/)![1];
    for (const name of GENERATED) {
      expect(html).not.toContain(`name="${name}"`);
      expect(originals).not.toContain(name);
    }
  });

  it("are never written by a form", async () => {
    const { request, row, patches } = setup();

    const created = await request("/invoices/new", { subtotal: "5", doubled: "1", label: "x" });
    expect(created.redirect).toContain("/invoices/2?flash=success");
    expect(row(2)).toEqual({ subtotal: 5, doubled: 10, label: "no 2" });

    const updated = await request("/invoices/2", { subtotal: "6", doubled: "1", label: "x" });
    expect(updated.redirect).toContain("flash=success");
    expect(row(2)).toEqual({ subtotal: 6, doubled: 12, label: "no 2" });
    expect(patches).toEqual([{ subtotal: 6 }]);
  });

  it("are rejected by patchRow", async () => {
    const { db, row } = setup();
    const patch = new TableRepository(db).patchRow("invoices", { id: "1" }, { subtotal: 1, doubled: 1 });
    await expect(patch).rejects.toThrow(/Generated column\(s\).*doubled/);
    expect(row(1)).toMatchObject({ subtotal: 21 });
  });

  it("do not include the hidden columns of a virtual table", async () => {
    const { db } = createTestDb("CREATE VIRTUAL TABLE docs USING fts5(title)");
    const { columns } = await new SchemaIntrospector(db).getTable("docs");
    expect(columns.map((c) => c.name)).toEqual(["title"]);
  });
});
