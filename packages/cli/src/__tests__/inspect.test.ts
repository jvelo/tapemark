/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { execSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname  } from "node:path";
import { fileURLToPath } from "node:url";
import BetterSqlite3 from "better-sqlite3";
import { describe, it, expect, beforeAll, afterAll } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "../../../..");
const CLI = `npx tsx ${join(ROOT, "packages/cli/src/index.ts")}`;
const DB1 = join(tmpdir(), `tapemark-test-${Date.now()}-1.db`);
const DB2 = join(tmpdir(), `tapemark-test-${Date.now()}-2.db`);

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tapemark-inspect-"));
  const raw1 = new BetterSqlite3(DB1);
  raw1.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT);
    INSERT INTO users VALUES (1, 'Alice', 'alice@example.com');
    INSERT INTO users VALUES (2, 'Bob', NULL);
    CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT, body TEXT);
    INSERT INTO posts VALUES (1, 'Hello', 'World');
  `);
  raw1.close();

  const raw2 = new BetterSqlite3(DB2);
  raw2.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, age INTEGER);
    CREATE TABLE tags (id INTEGER PRIMARY KEY, label TEXT);
  `);
  raw2.close();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  try { unlinkSync(DB1); } catch {}
  try { unlinkSync(DB2); } catch {}
});

function run(args: string): string {
  return execSync(`${CLI} ${args}`, {
    cwd: ROOT,
    encoding: "utf-8",
    timeout: 10000,
  });
}

describe("tapemark inspect", () => {
  it("lists tables with row counts", () => {
    const output = run(`inspect ${DB1}`);
    expect(output).toContain("users");
    expect(output).toContain("posts");
    expect(output).toContain("2 tables");
  });

  it("shows schema for a specific table", () => {
    const output = run(`inspect ${DB1} --show users`);
    expect(output).toContain("users (table, 2 rows)");
    expect(output).toContain("id");
    expect(output).toContain("name");
    expect(output).toContain("email");
    expect(output).toContain("INTEGER");
    expect(output).toContain("TEXT");
    expect(output).toContain("PK(1)");
    expect(output).toContain("NOT NULL");
  });

  it("compares schemas with --diff", () => {
    const output = run(`inspect ${DB1} --diff ${DB2}`);
    expect(output).toContain("Schemas differ");
    expect(output).toContain("posts (only in source)");
    expect(output).toContain("tags (only in target)");
    expect(output).toContain("email (only in source)");
    expect(output).toContain("age (only in target)");
  });

  it("reports identical schemas", () => {
    const output = run(`inspect ${DB1} --diff ${DB1}`);
    expect(output).toContain("identical");
  });

  it("treats a served database as identical to its original", () => {
    const served = join(dir, "served.db");
    copyFileSync(DB1, served);
    const raw = new BetterSqlite3(served);
    raw.exec("CREATE TABLE _tapemark_meta (key TEXT PRIMARY KEY, value TEXT)");
    raw.close();

    expect(run(`inspect ${DB1} --diff ${served}`)).toContain("identical");
  });

  it("handles any name and marks generated columns", () => {
    const file = join(dir, "odd.db");
    const raw = new BetterSqlite3(file);
    raw.exec(`
      CREATE TABLE "order ""items""" (id INTEGER PRIMARY KEY, "a b" TEXT, twice INTEGER AS (id * 2));
      INSERT INTO "order ""items""" (id) VALUES (1), (2);
      CREATE VIEW "all items" AS SELECT * FROM "order ""items""";
    `);
    raw.close();

    expect(run(`inspect ${file}`)).toMatch(/^order "items" +2 +3$/m);
    const shown = run(`inspect ${file} --show 'ORDER "items"'`);
    expect(shown).toContain('order "items" (table, 2 rows)');
    expect(shown).toMatch(/^twice +INTEGER +GENERATED$/m);
    expect(run(`inspect ${file} --show 'all items' --sql`)).toContain("CREATE VIEW");
  });

  it("errors on non-existent file", () => {
    expect(() => run("inspect /tmp/nonexistent-12345.db")).toThrow();
  });
});
