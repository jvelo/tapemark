/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import type { SchemaIntrospector } from "./schema";

/**
 * Minimal database interface that both D1 and native SQLite can implement.
 * Adapters wrap the underlying driver to match this shape.
 */
export interface Database {
  prepare(query: string): PreparedStatement;
}

/** Drivers return an integer that a number cannot hold exactly as a `bigint`
 *  where the platform allows it. */
export interface PreparedStatement {
  bind(...values: unknown[]): PreparedStatement;
  /** Return all rows from any row-returning statement — including
   *  `SELECT`, `INSERT … RETURNING`, `UPDATE … RETURNING`, `DELETE … RETURNING`. */
  all<T = Record<string, unknown>>(): Promise<T[]>;
  /** Return the first row from any row-returning statement (see `all`).
   *  Core uses this on `INSERT … RETURNING *` to recover auto-generated
   *  values, so adapters must support it on writes, not only on SELECTs. */
  first<T = Record<string, unknown>>(): Promise<T | null>;
  /** Execute a statement that returns no rows. */
  run(): Promise<void>;
}

/** SQLite type affinity, parsed from the raw column type string. */
export type ColumnAffinity = "text" | "numeric" | "integer" | "real" | "blob";

export interface Column {
  name: string;
  /** Raw type string from SQLite (e.g. "VARCHAR(255)", "INTEGER"). */
  rawType: string;
  /** Parsed affinity. */
  affinity: ColumnAffinity;
  nullable: boolean;
  defaultValue: string | null;
  /**
   * Position in the primary key (1-based), or `null` if the column is not
   * part of the primary key.
   */
  primaryKeyPosition: number | null;
  /** Whether SQLite computes the value (`GENERATED ALWAYS AS`), so that it
   *  cannot be written. */
  isGenerated: boolean;
}

export interface ForeignKey {
  /** Local column names, ordered by position in the constraint. */
  columns: string[];
  referencedTable: string;
  referencedColumns: string[];
  onUpdate: string;
  onDelete: string;
}

export interface Table {
  name: string;
  /** Whether this is a table or a view. */
  kind: "table" | "view";
  /** Whether the table has an implicit rowid column. False for views and WITHOUT ROWID tables. */
  hasRowid: boolean;
  columns: Column[];
  /** Ordered list of primary key column names. */
  primaryKey: string[];
  foreignKeys: ForeignKey[];
}

export interface Schema {
  tables: Table[];
  /** SHA-256 hash of the sorted CREATE TABLE statements, without Tapemark's own. */
  hash: string;
}

/** A stored value. `bigint` appears only for integers beyond the safe range of
 *  `number`. */
export type CellValue = string | number | bigint | null | Uint8Array;

export interface RowResult {
  columns: Column[];
  rows: Record<string, CellValue>[];
  /** Number of rows in the table, or 10,000 when `isTotalCapped`. */
  total: number;
  /** Whether counting stopped at 10,000 because the table has more rows. */
  isTotalCapped: boolean;
  hasNextPage: boolean;
  page: number;
  pageSize: number;
}

export interface RowData {
  values: Map<string, CellValue>;
  primaryKey: Map<string, CellValue>;
}

/** JSON Schema subset used for display type option definitions. */
export interface OptionSchema {
  type: "object";
  properties: Record<
    string,
    {
      type: "string" | "number" | "boolean";
      default?: unknown;
      description?: string;
      enum?: unknown[];
    }
  >;
}

export interface DisplayType {
  name: string;
  description: string;
  /** JSON Schema describing the configurable options. */
  schema: OptionSchema;
  /** Server-side: render a cell value to an HTML string. */
  render: (value: unknown, options: Record<string, unknown>) => string;
  /** Server-side: render the form input for editing. Never called for a BLOB.
   *  The input must submit `value` unchanged when the user leaves it alone
   *  (`null` submits as an empty string, newline style does not matter).
   *  Anything else reads as an edit: `<input type="color">`, for example,
   *  submits `#000000` for an empty value. */
  renderInput?: (
    column: Column,
    value: unknown,
    options: Record<string, unknown>,
  ) => string;
  /**
   * Tag name of a web component that progressively enhances the input.
   * The component receives the rendered input as its child.
   */
  editorComponent?: string;
}

export interface ColumnConfig {
  display?: string;
  options?: Record<string, unknown>;
  label?: string;
  hidden?: boolean;
  /** Force-render on the create form even when Tapemark would hide it
   *  (e.g. auto-generated INTEGER primary keys). Default `false`. */
  showOnCreate?: boolean;
}

export interface TableConfig {
  columns?: Record<string, ColumnConfig>;
  /** Render order for columns. Listed names render first in the given order;
   *  unlisted columns trail in schema order. Names that no longer match a
   *  column are silently ignored — Tapemark does not track schema renames. */
  order?: string[];
}

export interface TapemarkRequest {
  method: string;
  /** Path relative to the mount point (e.g. "/users", "/users/42"). */
  path: string;
  /** Route parameters extracted from path patterns (e.g. { table: "users", pk: "42" }). */
  params: Record<string, string>;
  /** URL query string parameters. */
  query: Record<string, string>;
  body?: Record<string, string | string[]>;
  /** Whether a page on another origin sent the request, as `isCrossOrigin`
   *  tells. The SQL console runs a query only when this is `false`. */
  crossOrigin?: boolean;
}

export interface TapemarkResponse {
  status: number;
  headers: Record<string, string>;
  html?: string;
  redirect?: string;
}

export interface RequestOverrides {
  /** Pre-resolved database for this request (bypasses options.db). */
  db?: Database;
  /** Framework env forwarded to hook/action handlers (e.g. Hono's `c.env`). */
  env?: unknown;
  /** Background-task host forwarded from the adapter (Workers' `executionCtx`,
   *  Vercel's `waitUntil`, etc.). Undefined on runtimes without the concept. */
  executionContext?: ExecutionContextLike;
}

/** A route handler is a pure async function. */
export type RouteHandler = (
  req: TapemarkRequest,
  ctx: TapemarkContext,
) => Promise<TapemarkResponse>;

export interface TableOptions {
  readonly?: boolean;
  hidden?: boolean;
  hooks?: TableHooks;
  actions?: Record<string, RowAction>;
}

/** Capability host for fire-and-forget work: `waitUntil(promise)` keeps a
 *  Promise alive past the response. Available on edge runtimes that share
 *  this idiom — Cloudflare Workers (`c.executionCtx`), Vercel
 *  (`@vercel/functions`'s `waitUntil`), and others. Undefined on runtimes
 *  without the concept (Node, Bun standalone), where hooks just fall back
 *  to plain async invocations. */
export interface ExecutionContextLike {
  waitUntil?: (promise: Promise<unknown>) => void;
}

/** Context passed to user-defined hooks and action handlers. `env` is
 *  `unknown` because the adapter's binding shape isn't known to core —
 *  cast at the call site (`ctx.env as MyEnv`) for typed access. */
export interface HookContext {
  db: Database;
  /** Framework env (e.g. Hono's `c.env`); undefined when not adapter-bound. */
  env?: unknown;
  /** Run `work` in the background when the runtime supports it
   *  (Workers/Vercel/etc.); otherwise await it inline. Always `await` the
   *  return value — it resolves immediately in background mode and after
   *  `work` settles in sync mode. Errors are surfaced as flash warnings in
   *  sync mode but only logged by the runtime in background mode. */
  background: (work: Promise<unknown>) => Promise<void>;
  request: TapemarkRequest;
}

/** A set of column writes — column name to value — as the payload for an
 *  update and what the `afterUpdate` hook receives. Values are typed cell
 *  values (`null`/numbers included), not just the form strings a submitted
 *  edit carries. A form edit carries an integer beyond the safe range of
 *  `number` as a decimal string, which SQLite stores as the exact integer. */
export type RowPatch = Record<string, CellValue>;

/** Result returned by an action handler. Surfaced as a flash message. */
export interface ActionResult {
  success: boolean;
  message?: string;
}

/** Context passed to action handlers. Extends {@link HookContext} with
 *  `update`, a guarded partial write to the action's row. */
export interface ActionContext extends HookContext {
  /** Update this action's row, writing only the columns in `values` and leaving
   *  every other column untouched, so an action never clobbers a column it
   *  doesn't set. Throws unless the row exists, every key is a real non-PK
   *  column on the table, and at least one settable column is given; PK columns
   *  in `values` are ignored. If the action declares `writes`, any provided
   *  column outside that list is additionally rejected.
   *
   *  Fires the table's `afterUpdate` hook after the write. A hook failure does
   *  not throw — the row write has already committed — and Tapemark surfaces it
   *  as a warning on the action's flash, so a handler stays focused on the
   *  action and need not thread the hook outcome through its own result. */
  update: (values: RowPatch) => Promise<void>;
}

/** A user-triggered named operation on a row, rendered as a button. */
export interface RowAction {
  /** Label shown on the button. */
  label: string;
  /** Handler invoked when the button is clicked. */
  handler: (
    pkValues: Record<string, string>,
    ctx: ActionContext,
  ) => Promise<ActionResult> | ActionResult;
  /** Restricts `ctx.update` to this set of columns, documenting the action's
   *  write footprint and rejecting any write outside it. Optional: when omitted,
   *  `ctx.update` may touch any real non-PK column (and `ctx.db` is always
   *  available for fully custom SQL regardless). */
  writes?: string[];
  /** Where to render this action button. Defaults: `detail: true`, `list: false`.
   *  Invocations from the list view redirect back to the list. */
  display?: { detail?: boolean; list?: boolean };
  /** UI-only predicate hiding the button when it doesn't apply to this row.
   *  Not enforced server-side; thrown errors are treated as "not visible". */
  visible?: (row: Record<string, CellValue>) => boolean;
  /** Collapse this action into a dropdown shared by every action with the
   *  same string, labeled by that string. Ungrouped actions stay standalone.
   *  The dropdown renders at the position of the group's first member. */
  group?: string;
}

/** Row-level lifecycle hooks. Only fire on writes that go through Tapemark —
 *  the admin form routes and an action's `ctx.update`; raw `ctx.db` SQL is an
 *  escape hatch and bypasses them. */
export interface TableHooks {
  /** After a row has been inserted. Receives the full inserted row. */
  afterInsert?: (
    row: Record<string, CellValue>,
    ctx: HookContext,
  ) => Promise<void> | void;
  /** After a row has been updated. Receives the PK and the written patch. */
  afterUpdate?: (
    pkValues: Record<string, string>,
    patch: RowPatch,
    ctx: HookContext,
  ) => Promise<void> | void;
  /** After a row has been deleted. Receives the PK of the deleted row. */
  afterDelete?: (
    pkValues: Record<string, string>,
    ctx: HookContext,
  ) => Promise<void> | void;
}

/**
 * Base configuration shared by direct users and adapters.
 * Adapters extend this to add framework-specific fields (like a
 * context-aware `db` accessor) while `createTapemark` accepts it
 * directly when the database is provided per-request via overrides.
 */
export interface TapemarkBaseOptions {
  /**
   * Authorization callback. Return `true` to allow, `false` for the default
   * 403, or a `TapemarkResponse` to override the denial (e.g. a redirect).
   * If omitted, the panel is unprotected.
   */
  authorize?: (req: TapemarkRequest) => Promise<boolean | TapemarkResponse>;
  /** URL prefix for generating internal links (e.g. "/admin"). */
  prefix?: string;
  /** Custom display type definitions. */
  displayTypes?: Record<string, DisplayType>;
  /** Per-table overrides. */
  tables?: Record<string, TableOptions>;
  /** Additional client-side scripts to load. */
  scripts?: string[];
  /** URL to link back to the host site. */
  siteUrl?: string;
  /** Label for the site link (e.g. "jvelo.at"). Defaults to "site". */
  siteName?: string;
  /** Display name shown in the top-left of the bar. Defaults to "tapemark". */
  name?: string;
  /**
   * Brand mark (emoji or short string) rendered before `name` and used as favicon.
   * Defaults to "🎞️" when `name` is not set, and to `false` when `name` is customized —
   * i.e. integrators who rebrand don't get tapemark's mark by accident. Pass a string
   * to override, or `false` to hide explicitly.
   */
  symbol?: string | false;
  /** Global read-only mode — disables all writes and deletes. */
  readonly?: boolean;
  /**
   * Adds a page that runs read-only SQL, and saved queries. It reads every
   * table, including `hidden` ones. Defaults to false.
   */
  sqlConsole?: boolean;
  /** Set to false to skip bundled fonts (when the host app already serves them). Defaults to true. */
  bundleFonts?: boolean;
  /** Theme name. Defaults to "hubot". */
  theme?: ThemeName;
  /** Constraint enforcement mode. Defaults to "enforce". */
  constraints?: ConstraintMode;
}

/** Full options for direct usage — `db` is required. */
export interface TapemarkOptions extends TapemarkBaseOptions {
  /** Database instance or factory. */
  db: Database | (() => Database);
}

export type ThemeName = "hubot" | "plex" | "depart";

/** "enforce" enables FK checks and HTML required attributes. "relaxed" disables
 *  both. The FK setting applies to the whole connection, including the host
 *  app's own queries on it. Cloudflare D1 always enforces foreign keys. */
export type ConstraintMode = "enforce" | "relaxed";

/**
 * Context passed to route handlers. Built once per request from
 * resolved options. Handlers never touch raw options.
 */
export interface TapemarkContext {
  db: Database;
  /** The schema of `db`, read at most once per request. */
  schema: SchemaIntrospector;
  prefix: string;
  siteUrl?: string;
  siteName: string;
  name: string;
  symbol: string | false;
  readonly: boolean;
  sqlConsole: boolean;
  constraints: ConstraintMode;
  theme: ThemeName;
  bundleFonts: boolean;
  displayTypes: Map<string, DisplayType>;
  tableOptions: Map<string, TableOptions>;
  scripts: string[];
  /** Framework env forwarded from the adapter; passed through to hook/action handlers. */
  env?: unknown;
  /** Framework execution context forwarded from the adapter. */
  executionContext?: ExecutionContextLike;
}
