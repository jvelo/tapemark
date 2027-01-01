# 🎞️ tapemark

A generic, self-contained database admin panel for SQLite. Browse and edit your data in a server-rendered UI, with [light and dark themes](#themes). Zero-config — point it at a `.db` file and go.

Framework-agnostic core with thin adapters. The core renders its pages with [Hono](https://hono.dev)'s JSX runtime, so `hono` (4.13.16 or later) is a peer dependency, but you don't need a Hono app to use it. Runs on Cloudflare Workers (D1) and Node.js (better-sqlite3).

## Quick start

```bash
npx @jvelo/tapemark-cli serve ~/path/to/your.db
```

Opens an admin UI at **http://127.0.0.1:3333**. Requires Node.js ≥ 22.

> Hacking on tapemark from a clone? Run `pnpm install`, then `pnpm exec tsx packages/cli/src/index.ts serve …` — the same CLI, straight from source.

### CLI commands

**Serve** — browse and edit a database in the browser:

```bash
# Single database
npx @jvelo/tapemark-cli serve ./data.db

# Multiple databases (each gets its own section); globs work too
npx @jvelo/tapemark-cli serve ./users.db ./content.db

# Options
npx @jvelo/tapemark-cli serve ./data.db --port 4000 --readonly --theme depart --constraints relaxed
```

> **No authentication.** `serve` listens on 127.0.0.1 only. `--host 0.0.0.0` exposes it to your network; prefer an SSH tunnel.

> **Browsing writes to the database.** Unless you pass `--readonly`, the first page load creates three tables in the file: `_tapemark_meta` (a schema version and hash, refreshed on each start), `_tapemark_table_config` (the display settings you save) and `_tapemark_saved_queries`. The UI hides them. To leave a file untouched, use `--readonly` or serve a copy.

**Inspect** — quick schema overview from the terminal:

```bash
# List tables and row counts
npx @jvelo/tapemark-cli inspect ./data.db

# Show columns for a specific table or view
npx @jvelo/tapemark-cli inspect ./data.db --show users

# Print its CREATE statement instead
npx @jvelo/tapemark-cli inspect ./data.db --show users --sql

# Compare schemas between two databases
npx @jvelo/tapemark-cli inspect ./local.db --diff ./production.db
```

Row counts in the UI stop at 10,000 and then show as "10,000+", so that large tables open fast. Views show no count on the home page. `inspect` prints exact counts.

## Embed in your app

Install the core plus the adapters you need:

```bash
npm i @jvelo/tapemark @jvelo/tapemark-hono @jvelo/tapemark-d1 hono          # Cloudflare Workers + D1
npm i @jvelo/tapemark @jvelo/tapemark-better-sqlite3 better-sqlite3 hono    # Node.js
```

As with the CLI, the first request creates `_tapemark_meta`, `_tapemark_table_config` and `_tapemark_saved_queries` in your database. Set `readonly: true` to prevent that; it also disables every edit. A per-table `readonly` does not prevent it.

### Hono (Cloudflare Workers / D1)

```typescript
import { tapemark } from "@jvelo/tapemark-hono";
import { createD1Adapter } from "@jvelo/tapemark-d1";

type Env = { DB: D1Database };

app.route("/admin", tapemark<Env>({
  db: (c) => createD1Adapter(c.env.DB),
  prefix: "/admin",
  authorize: async (c) => checkAdmin(c),
}));
```

`authorize` may also return a `Response` to override the default 403 — for
example, redirecting unauthenticated users to a login page:

```typescript
authorize: async (c) => {
  const user = await getSession(c);
  if (!user) return c.redirect(`/login?redirect=${encodeURIComponent(c.req.path)}`);
  return user.role === "admin";
}
```

Writes sent by pages on another origin get a 403 before `authorize` runs.

### Any framework

The core takes a plain request object and returns the response body as a string. Route everything under the prefix to it, including its own CSS and JS under `/_tapemark/`:

```typescript
import { createTapemark } from "@jvelo/tapemark";
import { createSqliteAdapter } from "@jvelo/tapemark-better-sqlite3";
import Database from "better-sqlite3";

const db = createSqliteAdapter(new Database("app.db"));
const core = createTapemark({ db, prefix: "/admin" });

// In your request handler:
const res = await core.handle({
  method: req.method,
  path: "/users",   // relative to the prefix
  params: {},
  query: {},        // parsed query string
  body: undefined,  // parsed form fields, on POST
});
// res.status, res.headers, and either res.html or res.redirect
```

The core does not see request headers, so reject cross-origin writes yourself before you read the body:

```typescript
import { isCrossOriginWrite } from "@jvelo/tapemark";

if (isCrossOriginWrite({
  method: req.method,
  host: req.headers.host,
  origin: req.headers.origin,
  secFetchSite: req.headers["sec-fetch-site"],
  // secure: true,  // when you know the request came over HTTPS: rejects http: origins
})) return forbidden(); // your framework's 403
```

### Options

```typescript
tapemark({
  db: (c) => createD1Adapter(c.env.DB),
  prefix: "/admin",
  name: "admin",              // display name in the top bar
  symbol: "🗄️",               // mark before the name, and favicon; false hides it
  siteUrl: "/",               // "← site" link
  siteName: "myapp",          // label for the site link
  theme: "hubot",             // "hubot" (default), "plex", or "depart" (see Themes)
  bundleFonts: true,          // false if the host app already serves the fonts
  sqlConsole: false,          // true adds the SQL console (see below), which reads every table
  readonly: false,            // true disables all writes, including tapemark's own tables
  constraints: "enforce",     // "enforce" (default) or "relaxed"
  authorize: async (c) => checkAdmin(c), // without this, anyone can use the panel
  displayTypes: {},           // custom display types, by name
  scripts: [],                // URLs of extra client-side scripts
  tables: {                   // per-table options
    sites: { readonly: true }, // or { hidden: true }, or hooks/actions (below)
    // hidden: true hides the table from the listing and makes every route for it
    // return 404 (so it can't be reached by direct URL). Foreign keys to it show plain
    // values. Table names match case-insensitively.
  },
});
```

> **`constraints` and your connection:** tapemark sets `PRAGMA foreign_keys` to `ON` for `"enforce"` and to `OFF` for `"relaxed"`, on the connection you pass in. Your app's own queries on that connection follow the same setting, so give tapemark a separate connection if you use `"relaxed"`. Cloudflare D1 always enforces foreign keys, whatever this setting.

### SQL console

The console runs a `SELECT` and shows up to 1,000 rows. Queries can be saved with a name and description, and then appear on the home page. `:name` placeholders become a small form. `serve` includes the console. In your app, turn it on with `sqlConsole: true`.

> **The console reads every table**, including `hidden` ones. Requests to it go through `authorize`, with a path that starts with `/_tapemark_sql` under the prefix, so you can allow it for some users only. The home page still shows them the names and descriptions of saved queries.

It cannot write: only a single `SELECT`, `VALUES` or `WITH ... SELECT` runs. Reads that have side effects are rejected, which includes most `pragma_*` tables. This covers the SQL you type, not the content of views that already exist. With `readonly: true`, queries run but cannot be saved.

- A heavy query cannot be interrupted. better-sqlite3 is synchronous, so it blocks the whole server until it ends.
- Queries can call the functions that your app registers on the connection, side effects included.
- Result columns named like integers, as in `SELECT 3, 1`, come first and in numeric order.
- The SQL and its parameters are in the URL, so they can end up in access logs.
- A link from another site fills in the editor but does not run. Browsers may hide where a link comes from over plain HTTP, except on localhost.

With [another framework](#any-framework), tell the core where each request comes from. Until you do, no query runs:

```typescript
import { isCrossOrigin } from "@jvelo/tapemark";

core.handle({
  // ...
  crossOrigin: isCrossOrigin({
    method: req.method,
    host: req.headers.host,
    origin: req.headers.origin ?? req.headers.referer,
    secFetchSite: req.headers["sec-fetch-site"],
  }),
});
```

### Themes

| Theme | Look |
|-------|------|
| `hubot` (default) | Light, sans-serif (Hubot Sans) |
| `plex` | Dark, condensed sans-serif (IBM Plex Sans Condensed) |
| `depart` | Dark, monospace, retro terminal (Departure Mono) |

Choose one with the `theme` option or `serve --theme`.

### Hooks and custom actions

Per-table **hooks** run automatically after a row is inserted, updated, or deleted through the admin UI. `afterUpdate` receives only the columns that were written, and does not run when a save changes nothing. Bulk delete runs `afterDelete` once per deleted row. Hooks do not run for updates and deletes on tables without a primary key. Handlers receive a `HookContext` with the request's DB, framework env, and a `background()` helper for fire-and-forget work.

```typescript
tapemark({
  db: (c) => createD1Adapter(c.env.DB),
  tables: {
    sites: {
      hooks: {
        afterInsert: async (row, ctx) => {
          // Slow work — defer past the response on runtimes that support it
          // (Workers, Vercel); awaited inline elsewhere.
          await ctx.background(fetchAndStoreMetadata(row, ctx));
        },
        afterUpdate: async (pk, patch, ctx) => { /* … */ },
        afterDelete: async (pk, ctx) => { /* … */ },
      },
    },
  },
});
```

Integers beyond 2^53 reach hooks as `bigint` when read with better-sqlite3, and as decimal strings in an edit form's patch. Cloudflare D1 rounds them on read.

Hook failures don't roll back the write — the row operation has already committed by the time the hook runs. Synchronous hook errors surface as a warning flash on the admin page; errors inside `ctx.background()` work are visible only when running inline (logged by the runtime when running via `waitUntil`).

**Custom row actions** render as extra buttons on the row detail page, separated visually from the form's `save` button. The handler receives the primary key and an `ActionContext` (a `HookContext` plus `update`, below), and returns an `ActionResult` that becomes the flash message.

```typescript
tables: {
  sites: {
    actions: {
      refetch: {
        label: "re-fetch metadata",
        handler: async (pk, ctx) => {
          await refetchSiteMetadata(pk, ctx);
          return { success: true, message: "metadata refreshed" };
        },
      },
      mark_done: {
        label: "mark done",
        display: { list: true },                    // also expose per-row in the list
        visible: (row) => row.status !== "done",    // hide once it's already done
        handler: async (pk, ctx) => { /* … */ },
      },
    },
  },
}
```

Where each action renders is controlled by `display`: defaults are `{ detail: true, list: false }`. Set `display.list: true` to expose the button per-row in the list view (invocations from there redirect back to the list); set `display.detail: false` to hide it from the row form. Actions are gated by the same `readonly` rules as updates and deletes.

The optional `visible(row) => boolean` predicate hides the button when the action wouldn't make sense for the current row (e.g. "mark done" on a task that's already done). It's a UI hint only — handlers are still reachable by direct POST and should validate their own invariants if they need to. A predicate that throws is treated as "not visible" so a buggy condition can't break the page render.

A handler can run whatever SQL it likes against `ctx.db`, but for the common case of patching the current row there's `ctx.update(values)`. It updates the action's row in place, writing only the keys you pass and leaving every other column untouched — so sibling actions that share a table don't clobber each other's columns, and a failure path that returns before calling `update` writes nothing. It throws if the row doesn't exist, a key isn't a real column on the table or is a generated column, or no settable column is given, so a typo or a stale request fails loudly instead of writing the wrong thing. (Raw `ctx.db` SQL is the escape hatch for anything else — inserts, multi-row writes — and stays outside the hook machinery.)

Because `ctx.update` is a Tapemark write, it fires the table's `afterUpdate` hook, so audit and indexing hooks run regardless of whether a row changed via the edit form or an action. A failing hook doesn't throw — the row write has already committed — and you don't have to handle it: the action stays focused on its own job, and Tapemark surfaces the hook failure as a warning on the action's flash, the same way it does for form edits.

```typescript
handler: async (pk, ctx) => {
  await ctx.update({ status: "done" });
  return { success: true, message: "marked done" };
  // if afterUpdate fails, the flash becomes a warning: "marked done — hook failed: …"
},
```

```typescript
actions: {
  touch: {
    label: "mark reviewed",
    handler: async (pk, ctx) => {
      await ctx.update({ reviewed_at: new Date().toISOString() });
      return { success: true };
    },
  },
}
```

Add `writes: [...]` to fence the action to a set of columns: `ctx.update` then additionally rejects any column outside the list, both documenting the action's footprint and guarding against an accidental write to a column it doesn't own.

```typescript
actions: {
  refetch: {
    label: "re-fetch metadata",
    writes: ["title", "description", "favicon_url"],
    handler: async (pk, ctx) => {
      const data = await fetchOpenGraph(pk.url);
      if (!data) return { success: false, message: "fetch failed" };
      await ctx.update({
        title: data.title,
        description: data.description,
        favicon_url: data.favicon,
      });
      return { success: true };
    },
  },
}
```

Set `group: "<label>"` to collapse several actions into one dropdown labeled by that string; actions sharing a group render together, ungrouped ones stay standalone, and the dropdown takes the position of the group's first member. The menu uses the native popover API with CSS anchor positioning — no client JavaScript. Browsers without anchor positioning center the menu instead of anchoring it under the trigger; it still opens, dismisses, and works.

```typescript
actions: {
  export_csv:  { label: "CSV",  group: "export", handler: async (pk, ctx) => { /* … */ } },
  export_json: { label: "JSON", group: "export", handler: async (pk, ctx) => { /* … */ } },
}
```

See [`examples/hooks-and-actions`](./examples/hooks-and-actions) for a runnable walk-through — a task list whose writes feed an audit log via hooks, plus `mark done` and `duplicate` row actions.

## Packages

| Package | Description |
|---------|-------------|
| `@jvelo/tapemark` | Core — router, schema introspection, CRUD, rendering, display types |
| `@jvelo/tapemark-cli` | CLI — `serve` and `inspect` commands |
| `@jvelo/tapemark-hono` | Hono sub-app adapter |
| `@jvelo/tapemark-d1` | Cloudflare D1 database adapter |
| `@jvelo/tapemark-better-sqlite3` | better-sqlite3 database adapter |

## Development

```bash
pnpm install
pnpm run lint         # eslint
pnpm run check        # typecheck
pnpm run test         # all tests
pnpm run build        # build all packages
pnpm run prerelease   # lint + check + test + build
pnpm run release:patch  # bump, tag, push (triggers publish on CI)
```

## License

[MPL-2.0](./LICENSE) © Jerome Velociter
