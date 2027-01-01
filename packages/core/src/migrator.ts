/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { computeSchemaHash } from "./schema";
import { SAVED_QUERIES_TABLE } from "./saved-queries";
import type { ConstraintMode, Database } from "./types";

/**
 * Current schema version for tapemark's internal tables.
 * Increment this when adding migrations.
 */
const CURRENT_VERSION = 2;

/**
 * Manages tapemark's own tables (_tapemark_meta, _tapemark_table_config,
 * _tapemark_saved_queries).
 * Auto-creates on first use, applies pending migrations on schema upgrades.
 */
export class TapemarkMigrator {
  private initialized = false;

  constructor(
    private db: Database,
    private readonly readonlyMode = false,
    private readonly constraints: ConstraintMode = "enforce",
  ) {}

  /** Ensure tapemark tables exist and are up to date. Idempotent. The stored
   *  schema hash is always written with new tables, and otherwise refreshed
   *  only on request. */
  async ensureReady({ refreshHash = true } = {}): Promise<void> {
    if (this.initialized) return;

    // The driver decides the default (better-sqlite3 turns enforcement on), so
    // set both modes. Applies to the connection, also in readonly mode.
    const foreignKeys = this.constraints === "enforce" ? "ON" : "OFF";
    await this.db.prepare(`PRAGMA foreign_keys = ${foreignKeys}`).run();

    // In readonly mode, skip all writes — tapemark tables may not exist.
    if (this.readonlyMode) {
      this.initialized = true;
      return;
    }

    const version = await this.getSchemaVersion();
    if (version === null) {
      await this.createInitialSchema();
    } else if (version < CURRENT_VERSION) {
      await this.applyMigrations(version);
    }

    if (refreshHash || version !== CURRENT_VERSION) await this.updateAppSchemaHash();
    this.initialized = true;
  }

  /** Reset initialized flag (useful after config writes that may change state). */
  resetInitialized(): void {
    this.initialized = false;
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

    await this.createSavedQueries();
    await this.setMeta("schema_version", String(CURRENT_VERSION));
  }

  /** Ids are random, so that a link to a deleted query never opens a newer one. */
  private async createSavedQueries(): Promise<void> {
    await this.db
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${SAVED_QUERIES_TABLE} (
          id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          sql TEXT NOT NULL
        )`,
      )
      .run();
  }

  /** Null when the tables do not exist. */
  private async getSchemaVersion(): Promise<number | null> {
    try {
      const row = await this.db
        .prepare(
          "SELECT value FROM _tapemark_meta WHERE key = 'schema_version'",
        )
        .first<{ value: string }>();
      return row ? parseInt(row.value, 10) : 0;
    } catch (err) {
      if (/no such table/.test(String(err))) return null;
      throw err;
    }
  }

  private async applyMigrations(fromVersion: number): Promise<void> {
    if (fromVersion < 2) await this.createSavedQueries();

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

