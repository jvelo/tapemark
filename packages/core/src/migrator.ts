/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { computeSchemaHash } from "./schema";
import type { ConstraintMode, Database } from "./types";

/**
 * Current schema version for tapemark's internal tables.
 * Increment this when adding migrations.
 */
const CURRENT_VERSION = 1;

/**
 * Manages tapemark's own tables (_tapemark_meta, _tapemark_table_config).
 * Auto-creates on first use, applies pending migrations on schema upgrades.
 */
export class TapemarkMigrator {
  private initialized = false;

  constructor(
    private db: Database,
    private readonly readonlyMode = false,
    private readonly constraints: ConstraintMode = "enforce",
  ) {}

  /** Ensure tapemark tables exist and are up to date. Idempotent. */
  async ensureReady(): Promise<void> {
    if (this.initialized) return;

    // FK enforcement is a read-side check too, so apply it even in readonly mode.
    if (this.constraints === "enforce") {
      await this.db.prepare("PRAGMA foreign_keys = ON").run();
    }

    // In readonly mode, skip all writes — tapemark tables may not exist.
    if (this.readonlyMode) {
      this.initialized = true;
      return;
    }

    const hasMetaTable = await this.tableExists("_tapemark_meta");

    if (!hasMetaTable) {
      await this.createInitialSchema();
    } else {
      const version = await this.getSchemaVersion();
      if (version < CURRENT_VERSION) {
        await this.applyMigrations(version);
      }
    }

    await this.updateAppSchemaHash();
    this.initialized = true;
  }

  /** Reset initialized flag (useful after config writes that may change state). */
  resetInitialized(): void {
    this.initialized = false;
  }

  private async tableExists(name: string): Promise<boolean> {
    const row = await this.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
      )
      .bind(name)
      .first<{ name: string }>();
    return row !== null;
  }

  private async createInitialSchema(): Promise<void> {
    await this.db
      .prepare(
        `CREATE TABLE IF NOT EXISTS _tapemark_meta (
          key TEXT PRIMARY KEY,
          value TEXT
        )`,
      )
      .run();

    await this.db
      .prepare(
        `CREATE TABLE IF NOT EXISTS _tapemark_table_config (
          table_name TEXT PRIMARY KEY,
          config TEXT NOT NULL DEFAULT '{}'
        )`,
      )
      .run();

    await this.setMeta("schema_version", String(CURRENT_VERSION));
  }

  private async getSchemaVersion(): Promise<number> {
    const row = await this.db
      .prepare(
        "SELECT value FROM _tapemark_meta WHERE key = 'schema_version'",
      )
      .first<{ value: string }>();
    return row ? parseInt(row.value, 10) : 0;
  }

  private async applyMigrations(fromVersion: number): Promise<void> {
    // Future migrations go here as a version switch:
    // if (fromVersion < 2) { ... }
    // if (fromVersion < 3) { ... }
    void fromVersion;

    await this.setMeta("schema_version", String(CURRENT_VERSION));
  }

  private async updateAppSchemaHash(): Promise<void> {
    const hash = await computeSchemaHash(this.db);
    await this.setMeta("app_schema_hash", hash);
  }

  private async setMeta(key: string, value: string): Promise<void> {
    await this.db
      .prepare("INSERT OR REPLACE INTO _tapemark_meta (key, value) VALUES (?, ?)")
      .bind(key, value)
      .run();
  }
}

