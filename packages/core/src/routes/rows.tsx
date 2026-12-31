/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { TapemarkLayout } from "../components/TapemarkLayout";
import { DataTable } from "../components/DataTable";
import { Pagination } from "../components/Pagination";
import { Flash } from "../components/Flash";
import { renderPage } from "../render";
import { SchemaIntrospector } from "../schema";
import { TableRepository, encodePk } from "../repository";
import { ConfigStore, orderColumns } from "../config";
import { omitHiddenReferences, resolveReferenceLabels } from "../references";
import { htmlResponse } from "./response";
import type { TapemarkContext, TapemarkRequest, TapemarkResponse } from "../types";

export async function rowsRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  const table = decodeURIComponent(req.params.table);
  const page = parseInt(req.query.page || "1", 10) || 1;
  const pageSize = 50;

  const introspector = new SchemaIntrospector(ctx.db);
  const tableInfo = await introspector.getTable(table);
  const repo = new TableRepository(ctx.db);
  const result = await repo.getRows(table, page, pageSize);
  const configStore = new ConfigStore(ctx.db);
  const visible = omitHiddenReferences(
    tableInfo.foreignKeys, await configStore.getTableConfig(table), ctx.tableOptions,
  );
  const tableConfig = await resolveReferenceLabels(
    ctx.db, visible.foreignKeys, result.rows, visible.tableConfig, ctx.prefix,
  );

  const hasPk = tableInfo.primaryKey.length > 0;
  const isView = tableInfo.kind === "view";
  const isReadonly = isView || ctx.readonly || ctx.tableOptions.get(table)?.readonly;

  const crumbs = [
    { label: "tables", href: ctx.prefix || "/" },
    { label: table },
  ];

  const html = renderPage(
    <TapemarkLayout
      title={table}
      prefix={ctx.prefix}
      name={ctx.name}
      symbol={ctx.symbol}
      siteUrl={ctx.siteUrl} siteName={ctx.siteName}
      crumbs={crumbs}
      scripts={ctx.scripts}
    >
      <Flash type={req.query.flash} message={req.query.msg} />
      <div class="tm-toolbar">
        <h2 class="tm-section-title">
          {table} <span class="tm-muted">({result.total})</span>
        </h2>
        <div class="tm-actions">
          {!ctx.readonly && (
            <a href={`${ctx.prefix}/${table}/_config`} class="tm-btn">
              config
            </a>
          )}
          {hasPk && !isReadonly && (
            <a
              href={`${ctx.prefix}/${table}/new`}
              class="tm-btn tm-btn-primary"
            >
              + new row
            </a>
          )}
        </div>
      </div>
      <DataTable
        columns={orderColumns(tableInfo.columns, tableConfig)}
        primaryKey={tableInfo.primaryKey}
        rows={result.rows}
        linkBase={`${ctx.prefix}/${table}`}
        encodePk={(row) => encodePk(tableInfo.primaryKey, row)}
        tableConfig={tableConfig}
        displayTypes={ctx.displayTypes}
        page={page}
        pageSize={pageSize}
        kind={tableInfo.kind}
        actions={isReadonly ? undefined : ctx.tableOptions.get(table)?.actions}
      />
      <div class="tm-table-footer">
        <Pagination
          page={page}
          pageSize={pageSize}
          total={result.total}
          baseUrl={`${ctx.prefix}/${table}`}
        />
        {hasPk && !isReadonly && (
          <tm-confirm-button data-message="delete selected rows?">
            <button
              type="submit"
              form="tm-bulk-form"
              class="tm-btn tm-btn-danger"
              id="tm-bulk-delete-btn"
              disabled
            >
              delete selected
            </button>
          </tm-confirm-button>
        )}
      </div>
    </TapemarkLayout>,
  );

  return htmlResponse(html);
}
