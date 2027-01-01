/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { TapemarkLayout } from "../components/TapemarkLayout";
import { renderCellContent } from "../components/DataTable";
import { Flash } from "../components/Flash";
import { NotFoundError } from "../errors";
import { renderPage } from "../render";
import { SAVED_QUERIES_TABLE, listSavedQueries, type SavedQuery } from "../saved-queries";
import { parseSelect, runSelect, type SelectResult } from "../select";
import { sqlConsoleUrl } from "../url";
import { assertWritable } from "./guard";
import { flashRedirect, htmlResponse } from "./response";
import type { DisplayType, TapemarkContext, TapemarkRequest, TapemarkResponse } from "../types";

type QueryDraft = Omit<SavedQuery, "id">;

interface Outcome {
  /** Names of the parameters in the SQL. */
  params: string[];
  result?: SelectResult;
  /** Why the query has not run. */
  notice?: string;
  error?: string;
}

async function lookUpSavedQuery(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<SavedQuery | undefined> {
  const id = decodeURIComponent(req.params.query);
  return (await listSavedQueries(ctx.db)).find((q) => q.id === id);
}

async function findSavedQuery(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<SavedQuery> {
  const saved = await lookUpSavedQuery(req, ctx);
  if (!saved) throw new NotFoundError("Saved query not found");
  return saved;
}

function readDraft(
  fields: Record<string, string | string[] | undefined>,
  saved?: SavedQuery,
): QueryDraft {
  return {
    name: String(fields.name ?? saved?.name ?? "").trim(),
    description: String(fields.description ?? saved?.description ?? "").trim(),
    // Browsers submit every newline as CRLF, which would end up in SQL strings.
    sql: String(fields.sql ?? saved?.sql ?? "").replace(/\r\n/g, "\n"),
  };
}

async function run(sql: string, req: TapemarkRequest, ctx: TapemarkContext): Promise<Outcome> {
  let params: string[] = [];
  if (!sql.trim()) return { params };
  try {
    const select = parseSelect(sql);
    params = [...new Set(select.params)];
    if (req.crossOrigin !== false) {
      return { params, notice: "This query has not run, because it may come from another site. Check it, then press run." };
    }
    if (params.some((name) => req.query[`:${name}`] === undefined)) {
      return { params, notice: "Fill in the parameters, then press run." };
    }
    const values = Object.fromEntries(params.map((name) => [name, req.query[`:${name}`]]));
    return { params, result: await runSelect(ctx.db, select, values) };
  } catch (err) {
    return { params, error: err instanceof Error ? err.message : String(err) };
  }
}

function ResultTable({
  result: { rows, isCapped },
  displayTypes,
}: {
  result: SelectResult;
  displayTypes: Map<string, DisplayType>;
}) {
  if (rows.length === 0) return <p class="tm-empty">no rows</p>;
  const columns = Object.keys(rows[0]);
  const count = rows.length.toLocaleString("en-US");
  return (
    <>
      {isCapped ? (
        <p class="tm-flash tm-flash-warning">
          Only the first {count} rows are shown. The query returns more.
        </p>
      ) : (
        <p class="tm-muted">{count} {rows.length === 1 ? "row" : "rows"}</p>
      )}
      <div class="tm-table-scroll">
        <table>
          <thead>
            <tr>{columns.map((name) => <th>{name}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr>
                {columns.map((name) => (
                  <td dangerouslySetInnerHTML={{ __html: renderCellContent(row[name], {}, displayTypes) }} />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function renderConsole(
  req: TapemarkRequest,
  ctx: TapemarkContext,
  draft: QueryDraft,
  { params, result, notice, error }: Outcome,
  saved?: SavedQuery,
): TapemarkResponse {
  const consoleUrl = sqlConsoleUrl(ctx.prefix);
  const url = sqlConsoleUrl(ctx.prefix, saved?.id);
  const title = saved?.name ?? "sql console";
  const isEditing =
    req.method === "POST" ||
    draft.name !== (saved?.name ?? "") ||
    draft.description !== (saved?.description ?? "");

  const html = renderPage(
    <TapemarkLayout
      title={title}
      prefix={ctx.prefix}
      name={ctx.name}
      symbol={ctx.symbol}
      siteUrl={ctx.siteUrl}
      siteName={ctx.siteName}
      crumbs={[
        { label: "tables", href: ctx.prefix || "/" },
        ...(saved ? [{ label: "sql console", href: consoleUrl }] : []),
        { label: title },
      ]}
      scripts={ctx.scripts}
    >
      <Flash type={req.query.flash} message={req.query.msg} />
      <h2 class="tm-section-title">{title}</h2>
      {saved?.description && <p>{saved.description}</p>}
      {/* One form, so that every button submits the SQL as it is in the editor. */}
      <form action={url} class="tm-form tm-sql-form">
        <div class="tm-field">
          <label for="tm-sql">sql</label>
          <textarea id="tm-sql" name="sql" rows={6} spellcheck={false} autocapitalize="off" required>
            {draft.sql}
          </textarea>
        </div>
        {params.map((name) => (
          <div class="tm-field tm-sql-param">
            <label for={`tm-param-${name}`}>:{name}</label>
            <input id={`tm-param-${name}`} name={`:${name}`} value={req.query[`:${name}`] ?? ""} />
          </div>
        ))}
        <div class="tm-actions">
          <button type="submit" class="tm-btn tm-btn-primary" formnovalidate>
            run
          </button>
        </div>
        {!ctx.readonly && (
          <details open={isEditing}>
            <summary>{saved ? "edit saved query" : "save query"}</summary>
            <div class="tm-field">
              <label for="tm-query-name">name</label>
              <input id="tm-query-name" name="name" value={draft.name} required />
            </div>
            <div class="tm-field">
              <label for="tm-query-description">description</label>
              <input id="tm-query-description" name="description" value={draft.description} />
            </div>
            <div class="tm-actions">
              <button type="submit" class="tm-btn" formmethod="post">
                save
              </button>
              {saved && (
                <tm-confirm-button data-message={`delete ${saved.name}?`}>
                  <button
                    type="submit"
                    class="tm-btn tm-btn-danger"
                    formmethod="post"
                    formaction={`${url}/delete`}
                    formnovalidate
                  >
                    delete
                  </button>
                </tm-confirm-button>
              )}
            </div>
          </details>
        )}
      </form>
      <Flash type="error" message={error} />
      <Flash type="warning" message={notice} />
      {result && <ResultTable result={result} displayTypes={ctx.displayTypes} />}
    </TapemarkLayout>,
  );
  return htmlResponse(html, error ? 400 : 200);
}

export async function sqlConsoleRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  const saved = req.params.query === undefined ? undefined : await findSavedQuery(req, ctx);
  const draft = readDraft(req.query, saved);
  return renderConsole(req, ctx, draft, await run(draft.sql, req, ctx), saved);
}

/** The submitted draft, as a new query because the one it edits is gone. */
function renderDeleted(req: TapemarkRequest, ctx: TapemarkContext): TapemarkResponse {
  const error = "Not saved: someone deleted this query. Save again to keep it as a new one.";
  return renderConsole(req, ctx, readDraft(req.body ?? {}), { params: [], error });
}

/** Insert or update a saved query, or show the form again if it is incomplete. */
async function saveQuery(
  req: TapemarkRequest,
  ctx: TapemarkContext,
  saved?: SavedQuery,
): Promise<TapemarkResponse> {
  const draft = readDraft(req.body ?? {});
  const { name, description, sql } = draft;
  if (!name || !sql.trim()) {
    const error = `Not saved: enter ${name ? "a query" : "a name"}`;
    return renderConsole(req, ctx, draft, { params: [], error }, saved);
  }

  const statement = saved
    ? `UPDATE ${SAVED_QUERIES_TABLE} SET name = ?, description = ?, sql = ? WHERE id = ? RETURNING id`
    : `INSERT INTO ${SAVED_QUERIES_TABLE} (name, description, sql) VALUES (?, ?, ?) RETURNING id`;
  const row = await ctx.db
    .prepare(statement)
    .bind(name, description, sql, ...(saved ? [saved.id] : []))
    .first<{ id: string }>();
  if (!row) return renderDeleted(req, ctx);
  return flashRedirect(sqlConsoleUrl(ctx.prefix, row.id), "success", "query saved");
}

export async function queryCreateRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  assertWritable(SAVED_QUERIES_TABLE, ctx);
  return saveQuery(req, ctx);
}

export async function queryUpdateRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  assertWritable(SAVED_QUERIES_TABLE, ctx);
  const saved = await lookUpSavedQuery(req, ctx);
  return saved ? saveQuery(req, ctx, saved) : renderDeleted(req, ctx);
}

export async function queryDeleteRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  assertWritable(SAVED_QUERIES_TABLE, ctx);
  const { id } = await findSavedQuery(req, ctx);
  await ctx.db.prepare(`DELETE FROM ${SAVED_QUERIES_TABLE} WHERE id = ?`).bind(id).run();
  return flashRedirect(sqlConsoleUrl(ctx.prefix), "success", "query deleted");
}
