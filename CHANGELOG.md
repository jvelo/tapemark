# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres
to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Security

- `serve` listens on 127.0.0.1 by default. Use `--host` to expose it. On loopback it
  rejects unexpected `Host` headers (DNS rebinding), and its pages cannot be framed.
- `serve` and the Hono adapter reject cross-origin writes with a 403. Other integrations
  can use the new `isCrossOriginWrite` helper.
- The `link` display only links http, https, mailto, tel and relative URLs. Display options
  and color values can no longer inject markup or CSS.
- Hidden tables no longer leak labels, links or names through foreign keys. Names in
  `tables` match case-insensitively.

### Added

- Conflict detection: an edit to a column that someone else changed is rejected with a
  409, and your input is kept.
- Generated columns: lists show them, edit forms show them read-only, and nothing writes
  them. `Column` has a new `isGenerated` field, and `inspect` marks them.
- `quoteIdentifier`, to use a table or column name in your own SQL.
- `TapemarkContext.schema`, the introspector that a request shares.
- Sort, filter and search in the list view of tables and views. The state lives in the URL
  and works without JavaScript. Pagination, bulk delete and list actions keep it.
- Filter menus list the most common values of the column with their counts.
  `TableRepository.getFacets` returns them, and the table option `facets: false` turns
  them off.
- `TableRepository.getRows` and `getRowAt` take an optional `ListQuery`. `RowResult` has a
  new `rowids` field, for tables without a primary key.

### Changed

- The URLs of the stylesheet and the script carry a version, so browsers load the new ones
  after an upgrade.
- Saving a row writes only the fields you changed. `afterUpdate` receives just those.
- `TableRepository.bulkDelete` returns `{ deleted, failures }`, `deleteRow` returns whether
  the row existed, and `updateRow` throws when the row does not exist.
- `CellValue` includes `bigint`, used only for integers beyond 2^53.
- The `hono` peer range is `^4.13.16` (was `>=4.0.0`), for its security fixes. The CLI
  depends on `hono` directly.
- Row counts stop at 10,000 and show as "10,000+". The home page does not count views.
  `RowResult` and `_lookup` responses have new `isTotalCapped` and `hasNextPage` fields.
- `constraints: "relaxed"` turns foreign keys off on better-sqlite3. It had no effect
  before. The setting applies to the whole connection you pass in.
- `SchemaIntrospector` reads each part of the schema once. Create a new one to see later
  changes. `getForeignKeys` leaves out constraints with a missing parent table or column.
- The schema hash ignores internal tables, so its value changes.

### Removed

- `Table.rowCount`. Introspection no longer counts rows.
- Display options that had no effect: `format` and `relative` on `datetime`,
  `maxDepth` and `collapsed` on `json`. Saved configs that contain them still work.

### Fixed

- Saving a row no longer corrupts BLOBs, rounds large integers, turns empty strings into
  NULL or overwrites concurrent edits to other columns.
- Large tables and views no longer freeze the server while it counts their rows (#44).
- Any table, column and action name works, including names with spaces, punctuation or
  non-ASCII letters. One such table used to make the home page a 404. Table names in URLs
  match case-insensitively.
- Foreign keys without a parent column (`REFERENCES parent`) or with a missing parent no
  longer break pages.
- A core that gets a different database per request prepares each one, not only the first.
- Saving the config page keeps display options that the form did not submit, and the page
  offers `maxLength` for `text`.
- `serve` gives databases with the same file name distinct URLs, such as `/data-2`.
- `inspect --diff` no longer reports a difference when only internal tables differ.
- BLOBs show as "BLOB · n bytes" and are read-only.
- Rows without a primary key are edited and deleted by rowid, not by position.
- Bulk delete runs `afterDelete` for each deleted row, and reports hook and database
  failures.
- Writes that a deferred constraint, `ON CONFLICT IGNORE` or a trigger discards are
  reported as errors, and no longer run hooks.
- The create page shows why an insert failed.
- `ctx.update` writes `bigint` values exactly, on D1 too.
- `serve` accepts form bodies up to 32 MiB (was 5 MiB), because an edit form also submits
  the original values.
- `inspect` closes the database when a command fails.
- Malformed percent-encoding in a path returns a 400 page.
- `serve` no longer drops a file named like a flag value, and reports invalid ports.
- `createD1Adapter` accepts Cloudflare's own `D1Database` type without a cast.
- Documentation: the CLI needs Node.js 22, the UI renders with `hono/jsx`, the default
  theme is light, and browsing without `readonly` creates two tables in the database.

## [0.9.0] - 2026-06-28

### Added

- `ctx.update(values)` in row actions: updates only the given columns of the action's row
  and fires `afterUpdate`. A failing hook turns the action's flash into a warning.
- `writes` on a row action, to restrict `ctx.update` to a set of columns.
- `ActionContext` and `RowPatch` types.

### Changed

- `afterUpdate` receives the values as written (numbers and `null` included) instead of
  the raw form strings.
- Handlers registered with `addRoute` receive `req.params` still percent-encoded.

### Fixed

- Foreign-key links work when the value contains `/` or other URL-special characters.
- Rows whose primary key contains `%` or `,` open correctly instead of failing or
  resolving to another row.

## [0.8.0] - 2026-06-20

### Added

- `group` on a row action, to collapse actions that share a label into one dropdown.

## [0.7.1] - 2026-06-14

### Fixed

- Save, delete and action buttons on the row page, and the redirect after an action, work
  when the primary key contains URL-special characters.

## [0.7.0] - 2026-06-14

### Changed

- Relicensed from MIT to **MPL-2.0**.
- Packages now publish to the public npm registry under `@jvelo/*`, instead of GitHub
  Packages.

### Added

- Per-package READMEs, license files, and npm metadata.

## [0.6.0] - 2026-06-13

Baseline release.
