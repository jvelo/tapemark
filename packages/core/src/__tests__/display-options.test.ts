/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { createTapemark } from "../router";
import { builtinDisplayTypes } from "../display";
import { createTestDb } from "../test-utils";
import type { TapemarkCore } from "../router";
import type { Column, OptionSchema, TapemarkRequest } from "../types";

function req(overrides: Partial<TapemarkRequest>): TapemarkRequest {
  return { method: "GET", path: "/", params: {}, query: {}, ...overrides };
}

describe("declared display options", () => {
  const column: Column = {
    name: "c",
    rawType: "TEXT",
    affinity: "text",
    nullable: true,
    defaultValue: null,
    primaryKeyPosition: null,
    isGenerated: false,
  };
  const value = "v".repeat(300);
  const stringValues: Record<string, string> = {
    colors: JSON.stringify({ [value]: "#123456" }),
    table: "other",
    labelColumn: "name",
  };

  const declared = Object.values(builtinDisplayTypes).flatMap((type) =>
    Object.entries(type.schema.properties).map(([key, prop]) => ({ type, key, prop })),
  );

  it.each(declared)("$type.name: $key changes the output", ({ type, key, prop }) => {
    // `labelColumn` only means something once a table is set.
    const base = key === "labelColumn" ? { table: "other" } : {};
    const changed =
      prop.type === "number" ? 7 : prop.type === "boolean" ? !prop.default : stringValues[key];
    const output = (options: Record<string, unknown>) =>
      type.render(value, options) + (type.renderInput?.(column, value, options) ?? "");

    expect(output({ ...base, [key]: changed })).not.toBe(output(base));
  });
});

describe("saved config with removed display options", () => {
  const LEGACY = {
    columns: {
      at: { display: "datetime", label: "When", options: { format: "YYYY", relative: true } },
      data: { display: "json", options: { maxDepth: 1, collapsed: true } },
    },
  };

  let core: TapemarkCore;

  beforeEach(async () => {
    const { db, raw } = createTestDb(`
      CREATE TABLE events (id INTEGER PRIMARY KEY, at TEXT, data TEXT);
      INSERT INTO events VALUES (1, '2026-01-02 03:04', '{"key":"value"}');
    `);
    core = createTapemark({ db });
    await core.handle(req({ path: "/" }));
    raw
      .prepare("INSERT INTO _tapemark_table_config (table_name, config) VALUES ('events', ?)")
      .run(JSON.stringify(LEGACY));
  });

  it("does not offer them on the config page", async () => {
    const res = await core.handle(req({ path: "/events/_config" }));
    expect(res.status).toBe(200);
    const json = res.html!.match(/id="tm-display-schemas">(.*?)<\/script>/s)![1];
    const schemas = JSON.parse(json) as Record<string, OptionSchema>;
    expect(schemas.datetime.properties).toEqual({});
    expect(schemas.json.properties).toEqual({});
  });

  it("still renders the list and the form", async () => {
    const list = await core.handle(req({ path: "/events" }));
    expect(list.status).toBe(200);
    expect(list.html).toContain("When");
    expect(list.html).toContain('<time class="tm-cell-datetime">2026-01-02 03:04</time>');
    expect(list.html).toContain("tm-cell-json");

    const form = await core.handle(req({ path: "/events/1" }));
    expect(form.status).toBe(200);
  });

  it.each([
    ["the current form", {}],
    ["a page opened before the upgrade", { at__opt__format: "YYYY", at__opt__relative: "1" }],
  ])("saves from %s", async (_from, staleFields) => {
    const res = await core.handle(
      req({
        method: "POST",
        path: "/events/_config",
        body: { at__display: "datetime", at__label: "Moment", data__display: "json", ...staleFields },
      }),
    );
    expect(res.redirect).toContain("flash=success");

    const list = await core.handle(req({ path: "/events" }));
    expect(list.status).toBe(200);
    expect(list.html).toContain("Moment");
    expect(list.html).toContain("2026-01-02 03:04");
  });
});

describe("saving the config page", () => {
  const CONFIG = {
    columns: {
      title: { options: { maxLength: 3 } },
      url: { display: "link", options: { truncate: 5, external: false } },
    },
  };

  async function save(body: TapemarkRequest["body"]) {
    const { db, raw } = createTestDb("CREATE TABLE pages (id INTEGER PRIMARY KEY, title TEXT, url TEXT)");
    const core = createTapemark({ db });
    await core.handle(req({ path: "/" }));
    raw
      .prepare("INSERT INTO _tapemark_table_config (table_name, config) VALUES ('pages', ?)")
      .run(JSON.stringify(CONFIG));
    await core.handle(req({ method: "POST", path: "/pages/_config", body }));
    const saved = raw.prepare("SELECT config FROM _tapemark_table_config").pluck().get() as string;
    return JSON.parse(saved).columns;
  }

  it("keeps the options that the form did not submit", async () => {
    expect(await save({ title__display: "text", url__display: "link" })).toEqual(CONFIG.columns);
  });

  it("merges the submitted options", async () => {
    // A checked box follows its hidden "0".
    expect(await save({
      title__display: "text",
      title__opt__maxLength: "9",
      url__display: "link",
      url__opt__external: ["0", "1"],
    })).toEqual({
      title: { options: { maxLength: 9 } },
      url: { display: "link", options: { truncate: 5 } },
    });
  });

  it("clears an emptied option and stores an unchecked box", async () => {
    expect(await save({
      title__display: "text",
      title__opt__maxLength: "",
      url__display: "link",
      url__opt__truncate: "",
      url__opt__external: "0",
    })).toEqual({ url: { display: "link", options: { external: false } } });
  });

  it("reads the reference of a table by any name", async () => {
    const { db } = createTestDb(`
      CREATE TABLE "order items?" (id INTEGER PRIMARY KEY);
      CREATE TABLE links (id INTEGER PRIMARY KEY, item INTEGER);
      INSERT INTO links VALUES (1, 5);
    `);
    const core = createTapemark({ db, prefix: "/admin" });
    await core.handle(req({
      method: "POST",
      path: "/links/_config",
      body: { item__display: "reference", item__opt__table: "ORDER items?" },
    }));

    const list = await core.handle(req({ path: "/links" }));
    expect(list.html).toContain('href="/admin/order%20items%3F/5" class="tm-cell-ref"');
  });

  it("drops the options of another display type", async () => {
    expect(await save({ title__display: "markdown", url__display: "text" })).toEqual({
      title: { display: "markdown" },
    });
  });
});
