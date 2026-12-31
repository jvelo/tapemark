/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { TapemarkLayout } from "../components/TapemarkLayout";
import { RowForm } from "../components/RowForm";
import { ConflictFlash, Flash } from "../components/Flash";
import { renderPage } from "../render";
import { ConfigStore, orderColumns, visibleColumns } from "../config";
import { parseListQuery } from "../list-query";
import { omitHiddenReferences } from "../references";
import { ConflictError, NotFoundError } from "../errors";
import { TableRepository, conflictingColumns, encodePk, type PositionedRow } from "../repository";
import { readRowEdit, type RowEdit } from "../row-edit";
import { tableUrl } from "../url";
import { assertWritable } from "./guard";
import { ALREADY_DELETED, NOTHING_TO_SAVE, flashRedirect, htmlResponse, redirect } from "./response";
import type { Table, TableConfig, TapemarkContext, TapemarkRequest, TapemarkResponse } from "../types";

/** The requested row of a table without a primary key, or of a view. The
 *  `rowid` query parameter identifies it. The index in the path only locates a
 *  row whose rowid is not known yet, because it shifts as rows come and go. It
 *  counts within the list that the other query parameters describe. */
async function findRow(
  req: TapemarkRequest,
  repo: TableRepository,
  table: Table,
  tableConfig: TableConfig,
): Promise<PositionedRow> {
  const { rowid } = req.query;
  if (rowid !== undefined && table.kind === "table") {
    return { rowid, row: await repo.getRow(table.name, { rowid }) };
  }
  const { query } = parseListQuery(req.query, visibleColumns(table.columns, tableConfig));
  return repo.getRowAt(table.name, parseIndex(req), query);
}

function parseIndex(req: TapemarkRequest): number {
  const index = parseInt(decodeURIComponent(req.params.index), 10);
  if (Number.isNaN(index) || index < 0) {
    throw new NotFoundError("Invalid row index");
  }
  return index;
}

/** The rowid that a write targets. Without one in the query, the index applies. */
async function writableRowid(
  req: TapemarkRequest,
  ctx: TapemarkContext,
  repo: TableRepository,
  table: Table,
): Promise<string> {
  assertWritable(table.name, ctx, table.kind);
  if (table.primaryKey.length > 0) {
    throw new NotFoundError(`Rows of "${table.name}" are addressed by primary key`);
  }
  if (req.query.rowid !== undefined) return req.query.rowid;
  const tableConfig = await new ConfigStore(ctx.db).getTableConfig(table.name);
  const { rowid } = await findRow(req, repo, table, tableConfig);
  if (rowid === null) {
    throw new NotFoundError(`Rows of "${table.name}" cannot be identified`);
  }
  return rowid;
}

export async function rowViewRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  return renderRowView(req, ctx);
}

async function renderRowView(
  req: TapemarkRequest,
  ctx: TapemarkContext,
  rejected?: RowEdit,
): Promise<TapemarkResponse> {
  const index = parseIndex(req);

  const tableInfo = await ctx.schema.getTable(decodeURIComponent(req.params.table));
  const table = tableInfo.name;
  const tablePath = tableUrl(ctx.prefix, table);
  const configStore = new ConfigStore(ctx.db);
  const { foreignKeys, tableConfig } = omitHiddenReferences(
    tableInfo.foreignKeys, await configStore.getTableConfig(table), ctx,
  );
  const { rowid, row } = await findRow(
    req, new TableRepository(ctx.db, ctx.schema), tableInfo, tableConfig,
  );
  if (tableInfo.primaryKey.length > 0) {
    return redirect(`${tablePath}/${encodePk(tableInfo.primaryKey, row)}`);
  }

  const rowPath = `${tablePath}/_row/${index}`;
  const rowQuery = `?rowid=${encodeURIComponent(String(rowid))}`;
  const isReadonly = rowid === null || ctx.readonly || ctx.tableOptions.get(table)?.readonly;

  const conflicts = rejected
    ? conflictingColumns(tableInfo.columns, row, rejected)
    : [];

  const crumbs = [
    { label: "tables", href: ctx.prefix || "/" },
    { label: table, href: tablePath },
    { label: `row ${index}` },
  ];

  const html = renderPage(
    <TapemarkLayout
      title={`${table} / row ${index}`}
      prefix={ctx.prefix}
      name={ctx.name}
      symbol={ctx.symbol}
      siteUrl={ctx.siteUrl}
      siteName={ctx.siteName}
      crumbs={crumbs}
      scripts={ctx.scripts}
    >
      {rejected ? (
        <ConflictFlash conflicts={conflicts} row={row} />
      ) : (
        <Flash type={req.query.flash} message={req.query.msg} />
      )}
      <h2 class="tm-section-title">
        {isReadonly ? "view row" : "edit row"}
      </h2>
      <RowForm
        columns={orderColumns(tableInfo.columns, tableConfig)}
        primaryKey={tableInfo.primaryKey}
        hasRowid={tableInfo.hasRowid}
        foreignKeys={foreignKeys}
        values={row}
        action={rowPath + rowQuery}
        submitLabel="save"
        formId={isReadonly ? undefined : "tm-edit-form"}
        formReadonly={isReadonly}
        tableConfig={tableConfig}
        constraints={ctx.constraints}
        displayTypes={ctx.displayTypes}
        prefix={ctx.prefix}
        input={rejected?.data}
        conflicts={conflicts}
      />
      {!isReadonly && (
        <div class="tm-row-actions">
          <button type="submit" form="tm-edit-form" class="tm-btn tm-btn-primary">
            save
          </button>
          <form
            method="post"
            action={`${rowPath}/delete${rowQuery}`}
            class="tm-delete-inline"
          >
            <tm-confirm-button data-message={`delete row ${index}?`}>
              <button type="submit" class="tm-btn tm-btn-danger">
                delete row
              </button>
            </tm-confirm-button>
          </form>
        </div>
      )}
    </TapemarkLayout>,
  );

  return htmlResponse(html, rejected ? 409 : 200);
}

export async function rowViewUpdateRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  const index = parseIndex(req);

  const tableInfo = await ctx.schema.getTable(decodeURIComponent(req.params.table));
  const table = tableInfo.name;
  const repo = new TableRepository(ctx.db, ctx.schema);
  const rowid = await writableRowid(req, ctx, repo, tableInfo);

  const listPath = tableUrl(ctx.prefix, table);
  const rowPath = `${listPath}/_row/${index}?rowid=${encodeURIComponent(rowid)}`;
  const { data, originals } = readRowEdit(req.body, tableInfo.columns);
  if (originals && Object.keys(data).length === 0) {
    return flashRedirect(rowPath, "success", NOTHING_TO_SAVE);
  }

  try {
    const patch = await repo.updateRow(table, { rowid }, data, originals);
    const message = Object.keys(patch).length === 0 ? NOTHING_TO_SAVE : "row updated";
    // Editing the identifier of a virtual table moves the row to another rowid.
    const isInPlace = await repo.hasRow(table, { rowid });
    return flashRedirect(isInPlace ? rowPath : listPath, "success", message);
  } catch (err) {
    if (!(err instanceof ConflictError)) throw err;
    return renderRowView(req, ctx, { data, originals });
  }
}

export async function rowViewDeleteRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  const tableInfo = await ctx.schema.getTable(decodeURIComponent(req.params.table));
  const table = tableInfo.name;
  const repo = new TableRepository(ctx.db, ctx.schema);
  const rowid = await writableRowid(req, ctx, repo, tableInfo);

  const listPath = tableUrl(ctx.prefix, table);
  if (!(await repo.deleteRow(table, { rowid }))) {
    return flashRedirect(listPath, "warning", ALREADY_DELETED);
  }
  return flashRedirect(listPath, "success", "row deleted");
}
