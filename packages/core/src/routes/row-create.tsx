/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { TapemarkLayout } from "../components/TapemarkLayout";
import { RowForm } from "../components/RowForm";
import { Flash } from "../components/Flash";
import { renderPage } from "../render";
import { SchemaIntrospector } from "../schema";
import { TableRepository, encodePk } from "../repository";
import { ConfigStore, orderColumns } from "../config";
import { omitHiddenReferences } from "../references";
import { fireAfterInsert, flashForHookResult } from "../hooks";
import { assertWritable } from "./guard";
import { flashRedirect, htmlResponse } from "./response";
import type { TapemarkContext, TapemarkRequest, TapemarkResponse } from "../types";

export async function rowCreateRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  const table = decodeURIComponent(req.params.table);

  const introspector = new SchemaIntrospector(ctx.db);
  const tableInfo = await introspector.getTable(table);
  const configStore = new ConfigStore(ctx.db);
  const { foreignKeys, tableConfig } = omitHiddenReferences(
    tableInfo.foreignKeys, await configStore.getTableConfig(table), ctx,
  );

  const crumbs = [
    { label: "tables", href: ctx.prefix || "/" },
    { label: table, href: `${ctx.prefix}/${table}` },
    { label: "new" },
  ];

  const html = renderPage(
    <TapemarkLayout
      title={`${table} / new`}
      prefix={ctx.prefix}
      name={ctx.name}
      symbol={ctx.symbol}
      siteUrl={ctx.siteUrl} siteName={ctx.siteName}
      crumbs={crumbs}
      scripts={ctx.scripts}
    >
      <Flash type={req.query.flash} message={req.query.msg} />
      <h2 class="tm-section-title">new row</h2>
      <RowForm
        columns={orderColumns(tableInfo.columns, tableConfig)}
        primaryKey={tableInfo.primaryKey}
        hasRowid={tableInfo.hasRowid}
        foreignKeys={foreignKeys}
        action={`${ctx.prefix}/${table}/new`}
        submitLabel="create"
        tableConfig={tableConfig}
        constraints={ctx.constraints}
        displayTypes={ctx.displayTypes}
        prefix={ctx.prefix}
      />
    </TapemarkLayout>,
  );

  return htmlResponse(html);
}

export async function rowInsertRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  const table = decodeURIComponent(req.params.table);
  assertWritable(table, ctx);

  const introspector = new SchemaIntrospector(ctx.db);
  const tableInfo = await introspector.getTable(table);
  const repo = new TableRepository(ctx.db);

  const data: Record<string, string> = {};
  if (req.body) {
    for (const col of tableInfo.columns) {
      if (col.name in req.body) {
        data[col.name] = String(req.body[col.name]);
      }
    }
  }

  const insertedRow = await repo.insertRow(table, data);

  const hookError = await fireAfterInsert(table, insertedRow, ctx, req);
  const { flash, message } = flashForHookResult("row created", hookError);

  const pk = encodePk(tableInfo.primaryKey, insertedRow);
  return flashRedirect(`${ctx.prefix}/${table}/${pk}`, flash, message);
}
