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
import { ActiveListQuery, SearchBox } from "../components/ListControls";
import { Flash } from "../components/Flash";
import { renderPage } from "../render";
import { formatRowCount } from "../sql";
import { tableUrl } from "../url";
import { TableRepository, encodePk } from "../repository";
import { ConfigStore, orderColumns, visibleColumns } from "../config";
import {
  countFilterValues,
  filterKeys,
  filterParam,
  listUrl,
  MAX_FILTER_VALUES,
  parseListQuery,
  pickListParams,
} from "../list-query";
import { omitHiddenReferences, resolveKeyLabels, resolveReferenceLabels } from "../references";
import { htmlResponse, redirect } from "./response";
import type { TapemarkContext, TapemarkRequest, TapemarkResponse } from "../types";

export async function rowsRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  const page = Math.max(1, parseInt(req.query.page || "1", 10) || 1);
  const pageSize = 50;

  const tableInfo = await ctx.schema.getTable(decodeURIComponent(req.params.table));
  const table = tableInfo.name;
  const tablePath = tableUrl(ctx.prefix, table);

  // The filter form submits its fields apart, because only the server can build
  // the parameter that names the column.
  const { column, op = "", ...fields } = req.query;
  if (column !== undefined) {
    const current = pickListParams(req.query);
    if (op !== "in") {
      const added = filterParam(column, op, fields.value ?? "");
      return redirect(listUrl(tablePath, { ...current, ...added }));
    }
    const { [`where.${column}.in`]: _replaced, ...others } = current;
    const picks = Object.keys(fields).filter((key) => key.startsWith("pick."));
    const room = Math.max(0, MAX_FILTER_VALUES - countFilterValues(others));
    // The form lists the values that were already selected first, so they stay.
    const kept = picks.slice(0, room);
    const added = kept.length > 0
      ? filterParam(column, op, kept.map((key) => fields[key]).join(","))
      : {};
    const warning = kept.length < picks.length && {
      flash: "warning",
      msg: `applied ${kept.length} of ${picks.length} selected values: the filters of a list take ${MAX_FILTER_VALUES} in total`,
    };
    return redirect(listUrl(tablePath, { ...others, ...added, ...warning }));
  }

  const configStore = new ConfigStore(ctx.db);
  const visible = omitHiddenReferences(
    tableInfo.foreignKeys, await configStore.getTableConfig(table), ctx,
  );
  const { query, params, ignored } = parseListQuery(
    req.query, visibleColumns(tableInfo.columns, visible.tableConfig),
  );
  const repo = new TableRepository(ctx.db, ctx.schema);
  const result = await repo.getRows(table, page, pageSize, query);
  const tableConfig = await resolveReferenceLabels(
    ctx.db, visible.foreignKeys, result.rows, visible.tableConfig, ctx.prefix, ctx.schema,
  );
  const labelOf = await resolveKeyLabels(
    ctx, visible.foreignKeys, visible.tableConfig,
    query.filters.flatMap((f) => filterKeys(f).map((key) => ({ column: f.column, key }))),
  );

  const hasPk = tableInfo.primaryKey.length > 0;
  const isView = tableInfo.kind === "view";
  const isReadonly = isView || ctx.readonly || ctx.tableOptions.get(table)?.readonly;

  const columns = orderColumns(tableInfo.columns, tableConfig);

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
      {ignored.length > 0 && (
        <Flash type="warning" message={`ignored: ${ignored.join(", ")}`} />
      )}
      <div class="tm-toolbar">
        <h2 class="tm-section-title">
          {table} <span class="tm-muted">({formatRowCount(result)})</span>
        </h2>
        <div class="tm-list-query">
          <SearchBox
            action={tablePath}
            columns={columns}
            params={params}
            tableConfig={tableConfig}
          />
          <ActiveListQuery
            action={tablePath}
            query={query}
            params={params}
            tableConfig={tableConfig}
            labelOf={labelOf}
          />
        </div>
        <div class="tm-actions">
          {!ctx.readonly && (
            <a href={`${tablePath}/_config`} class="tm-btn">
              config
            </a>
          )}
          {hasPk && !isReadonly && (
            <a
              href={`${tablePath}/new`}
              class="tm-btn tm-btn-primary"
            >
              + new row
            </a>
          )}
        </div>
      </div>
      <DataTable
        columns={columns}
        primaryKey={tableInfo.primaryKey}
        foreignKeys={visible.foreignKeys}
        rows={result.rows}
        rowids={result.rowids}
        params={params}
        linkBase={tablePath}
        encodePk={(row) => encodePk(tableInfo.primaryKey, row)}
        tableConfig={tableConfig}
        displayTypes={ctx.displayTypes}
        page={page}
        pageSize={pageSize}
        kind={tableInfo.kind}
        hasFacets={ctx.tableOptions.get(table)?.facets !== false}
        actions={isReadonly ? undefined : ctx.tableOptions.get(table)?.actions}
      />
      <div class="tm-table-footer">
        <Pagination result={result} baseUrl={tablePath} params={params} />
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
