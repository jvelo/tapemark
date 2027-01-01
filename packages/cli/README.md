# @jvelo/tapemark-cli

Zero-config CLI for [Tapemark](https://github.com/jvelo/tapemark) — browse and edit SQLite databases in a server-rendered admin UI.

```bash
# Browse & edit in the browser (http://127.0.0.1:3333)
npx @jvelo/tapemark-cli serve ./data.db

# Quick schema overview in the terminal
npx @jvelo/tapemark-cli inspect ./data.db
```

`serve` options: `--port`, `--host` (127.0.0.1 by default; there is no authentication), `--readonly`, `--theme <hubot|plex|depart>`, `--constraints <enforce|relaxed>`. Pass multiple `.db` files (or globs) to serve several at once. Requires Node.js ≥ 22.

Without `--readonly`, the first page load creates three tables in the database: `_tapemark_meta`, `_tapemark_table_config` and `_tapemark_saved_queries`.

See the [main README](https://github.com/jvelo/tapemark#readme) for full usage.

## License

[MPL-2.0](./LICENSE)
