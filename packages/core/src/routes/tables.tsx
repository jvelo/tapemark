/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { TapemarkLayout } from "../components/TapemarkLayout";
import { renderPage } from "../render";
import { countRows, formatRowCount, quoteIdentifier } from "../sql";
import { listSavedQueries } from "../saved-queries";
import { sqlConsoleUrl, tableUrl } from "../url";
import { htmlResponse } from "./response";
import type { TapemarkContext, TapemarkRequest, TapemarkResponse } from "../types";

interface TableListItem {
  name: string;
  rows: string;
}

function TableList({ items, prefix }: { items: TableListItem[]; prefix: string }) {
  if (items.length === 0) return null;
  return (
    <table class="tm-table-compact">
      <thead>
        <tr>
          <th>name</th>
          <th>rows</th>
        </tr>
      </thead>
      <tbody>
        {items.map((t) => (
          <tr>
            <td>
              <a href={tableUrl(prefix, t.name)}>{t.name}</a>
            </td>
            <td class="tm-muted">{t.rows}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export async function tablesRoute(
  _req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  const visible = (await ctx.schema.getTableEntries()).filter(
    (t) => !ctx.tableOptions.get(t.name)?.hidden,
  );

  const tables = await Promise.all(
    visible
      .filter((t) => t.kind === "table")
      .map(async ({ name }) => ({
        name,
        rows: formatRowCount(await countRows(ctx.db, quoteIdentifier(name))),
      })),
  );
  // Even a bounded count can run a view's whole query, so show none.
  const views = visible
    .filter((t) => t.kind === "view")
    .map(({ name }) => ({ name, rows: "—" }));

  const queries = ctx.sqlConsole ? await listSavedQueries(ctx.db) : [];

  const html = renderPage(
    <TapemarkLayout title="tables" prefix={ctx.prefix} name={ctx.name} symbol={ctx.symbol} siteUrl={ctx.siteUrl} siteName={ctx.siteName} scripts={ctx.scripts}>
      <div class="tm-toolbar">
        <h2 class="tm-section-title">tables</h2>
        {ctx.sqlConsole && <a href={sqlConsoleUrl(ctx.prefix)} class="tm-btn">sql console</a>}
      </div>
      <TableList items={tables} prefix={ctx.prefix} />
      {views.length > 0 && (
        <>
          <h2 class="tm-section-title tm-section-views">views</h2>
          <TableList items={views} prefix={ctx.prefix} />
        </>
      )}
      {queries.length > 0 && (
        <>
          <h2 class="tm-section-title tm-section-views">saved queries</h2>
          <table class="tm-table-compact">
            <thead>
              <tr>
                <th>name</th>
                <th>description</th>
              </tr>
            </thead>
            <tbody>
              {queries.map((q) => (
                <tr>
                  <td>
                    <a href={sqlConsoleUrl(ctx.prefix, q.id)}>{q.name}</a>
                  </td>
                  <td class="tm-muted">{q.description}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </TapemarkLayout>,
  );

  return htmlResponse(html);
}
