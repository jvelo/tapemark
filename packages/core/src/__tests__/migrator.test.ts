/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { createSqliteAdapter } from "@jvelo/tapemark-better-sqlite3";
import { TapemarkMigrator } from "../migrator";
import { createTapemark } from "../router";
import { createTestDb } from "../test-utils";
import type { ConstraintMode, Database } from "../types";
import type BetterSqlite3 from "better-sqlite3";

const SCHEMA = `
  CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT);
`;

describe("TapemarkMigrator", () => {
  let db: Database;
  let raw: BetterSqlite3.Database;
  let migrator: TapemarkMigrator;

  beforeEach(() => {
    ({ db, raw } = createTestDb(SCHEMA));
    migrator = new TapemarkMigrator(db);
  });

  it("creates _tapemark_meta and _tapemark_table_config on first run", async () => {
    await migrator.ensureReady();

    const tables = raw
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as { name: string }[];

    const names = tables.map((t) => t.name);
    expect(names).toContain("_tapemark_meta");
    expect(names).toContain("_tapemark_table_config");
  });

  it("sets schema_version in _tapemark_meta", async () => {
    await migrator.ensureReady();

    const row = raw
      .prepare("SELECT value FROM _tapemark_meta WHERE key = 'schema_version'")
      .get() as { value: string };

    expect(parseInt(row.value, 10)).toBeGreaterThanOrEqual(1);
  });

  it("computes and stores app_schema_hash", async () => {
    await migrator.ensureReady();

    const row = raw
      .prepare("SELECT value FROM _tapemark_meta WHERE key = 'app_schema_hash'")
      .get() as { value: string };

    expect(row.value).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is idempotent (second call is a no-op)", async () => {
    await migrator.ensureReady();
    const hash1 = (
      raw
        .prepare("SELECT value FROM _tapemark_meta WHERE key = 'app_schema_hash'")
        .get() as { value: string }
    ).value;

    await migrator.ensureReady();
    const hash2 = (
      raw
        .prepare("SELECT value FROM _tapemark_meta WHERE key = 'app_schema_hash'")
        .get() as { value: string }
    ).value;

    expect(hash1).toBe(hash2);
  });

  it("re-runs after resetInitialized()", async () => {
    await migrator.ensureReady();
    migrator.resetInitialized();

    // Should not throw — just re-checks and updates
    await expect(migrator.ensureReady()).resolves.toBeUndefined();
  });
});

describe("upgrades", () => {
  it("adds the saved queries table to version 1 and keeps the config", async () => {
    const { db, raw } = createTestDb(`${SCHEMA}
      CREATE TABLE _tapemark_meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE _tapemark_table_config (table_name TEXT PRIMARY KEY, config TEXT NOT NULL DEFAULT '{}');
      INSERT INTO _tapemark_meta VALUES ('schema_version', '1');
      INSERT INTO _tapemark_table_config VALUES ('users', '{"order":["name"]}');
    `);

    await new TapemarkMigrator(db).ensureReady();

    expect(raw.prepare("SELECT count(*) FROM _tapemark_saved_queries").pluck().get()).toBe(0);
    expect(raw.prepare("SELECT value FROM _tapemark_meta WHERE key = 'schema_version'").pluck().get()).toBe("2");
    expect(raw.prepare("SELECT config FROM _tapemark_table_config").pluck().get()).toBe('{"order":["name"]}');
  });
});

describe("constraints", () => {
  const FK_SCHEMA = `
    CREATE TABLE parent (id INTEGER PRIMARY KEY);
    CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id));
  `;
  const insertOrphan = (db: Database, constraints: ConstraintMode | undefined) =>
    createTapemark({ db, constraints }).handle({
      method: "POST", path: "/child/new", params: {}, query: {}, body: { parent_id: "42" },
    });

  it.each([undefined, "enforce"] as const)("%s rejects an orphan, whatever the connection had", async (mode) => {
    const { db, raw } = createTestDb(FK_SCHEMA);
    raw.pragma("foreign_keys = OFF");
    const res = await insertOrphan(db, mode);
    expect(res.redirect).toContain("FOREIGN%20KEY%20constraint%20failed");
    expect(raw.pragma("foreign_keys", { simple: true })).toBe(1);
  });

  it("relaxed accepts an orphan", async () => {
    const { db, raw } = createTestDb(FK_SCHEMA);
    const res = await insertOrphan(db, "relaxed");
    expect(res.redirect).toContain("flash=success");
    expect(raw.prepare("SELECT parent_id FROM child").pluck().get()).toBe(42);
    expect(raw.pragma("foreign_keys", { simple: true })).toBe(0);
  });
});

describe("a core that gets its database per request", () => {
  const visit = { method: "GET", path: "/users", params: {}, query: {} };

  it("prepares each database", async () => {
    const core = createTapemark({ constraints: "relaxed" });
    for (const { db, raw } of [createTestDb(SCHEMA), createTestDb(SCHEMA)]) {
      raw.exec("INSERT INTO users VALUES (1, 'Alice')");
      await core.handle(visit, { db });
      const saved = await core.handle(
        { ...visit, method: "POST", path: "/users/_config", body: { name__label: "Full name" } },
        { db },
      );
      expect(saved.redirect).toContain("flash=success");
      expect((await core.handle(visit, { db })).html).toContain("Full name");
      expect(raw.pragma("foreign_keys", { simple: true })).toBe(0);
      expect(raw.prepare("SELECT key FROM _tapemark_meta ORDER BY key").pluck().all())
        .toEqual(["app_schema_hash", "schema_version"]);
    }
  });

  it("does not write to a ready database again when its adapter is recreated", async () => {
    const core = createTapemark({});
    const { raw } = createTestDb(SCHEMA);
    await core.handle(visit, { db: createSqliteAdapter(raw) });
    const changes = () => raw.prepare("SELECT total_changes()").pluck().get();
    const before = changes();

    const res = await core.handle(visit, { db: createSqliteAdapter(raw) });

    expect(res.status).toBe(200);
    expect(changes()).toBe(before);
  });
});
