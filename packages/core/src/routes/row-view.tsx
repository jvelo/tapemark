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
import { SchemaIntrospector } from "../schema";
import { ConfigStore, orderColumns } from "../config";
import { omitHiddenReferences } from "../references";
import { ConflictError, NotFoundError } from "../errors";
import { TableRepository, conflictingColumns, encodePk, type PositionedRow } from "../repository";
import { readRowEdit, type RowEdit } from "../row-edit";
import { assertWritable } from "./guard";
import { ALREADY_DELETED, NOTHING_TO_SAVE, flashRedirect, htmlResponse, redirect } from "./response";
import type { Table, TapemarkContext, TapemarkRequest, TapemarkResponse } from "../types";

/** The requested row of a table without a primary key, or of a view. The
 *  `rowid` query parameter identifies it. The index in the path only locates a
 *  row whose rowid is not known yet, because it shifts as rows come and go. */
async function findRow(
  req: TapemarkRequest,
  repo: TableRepository,
  table: Table,
): Promise<PositionedRow> {
  const { rowid } = req.query;
  if (rowid !== undefined && table.kind === "table") {
    return { rowid, row: await repo.getRow(table.name, { rowid }) };
  }
  return repo.getRowAt(table.name, parseIndex(req));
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
  const rowid = req.query.rowid ?? (await repo.getRowAt(table.name, parseIndex(req))).rowid;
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
  const table = decodeURIComponent(req.params.table);
  const index = parseIndex(req);

  const introspector = new SchemaIntrospector(ctx.db);
  const tableInfo = await introspector.getTable(table);
  const configStore = new ConfigStore(ctx.db);
  const { foreignKeys, tableConfig } = omitHiddenReferences(
    tableInfo.foreignKeys, await configStore.getTableConfig(table), ctx,
  );
  const { rowid, row } = await findRow(req, new TableRepository(ctx.db), tableInfo);
  if (tableInfo.primaryKey.length > 0) {
    return redirect(`${ctx.prefix}/${table}/${encodePk(tableInfo.primaryKey, row)}`);
  }

  const rowPath = `${ctx.prefix}/${table}/_row/${index}`;
  const rowQuery = `?rowid=${encodeURIComponent(String(rowid))}`;
  const isReadonly = rowid === null || ctx.readonly || ctx.tableOptions.get(table)?.readonly;

  const conflicts = rejected
    ? conflictingColumns(tableInfo.columns, row, rejected)
    : [];

  const crumbs = [
    { label: "tables", href: ctx.prefix || "/" },
    { label: table, href: `${ctx.prefix}/${table}` },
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
  const table = decodeURIComponent(req.params.table);
  const index = parseIndex(req);

  const tableInfo = await new SchemaIntrospector(ctx.db).getTable(table);
  const repo = new TableRepository(ctx.db);
  const rowid = await writableRowid(req, ctx, repo, tableInfo);

  const rowPath = `${ctx.prefix}/${table}/_row/${index}?rowid=${encodeURIComponent(rowid)}`;
  const { data, originals } = readRowEdit(req.body, tableInfo.columns);
  if (originals && Object.keys(data).length === 0) {
    return flashRedirect(rowPath, "success", NOTHING_TO_SAVE);
  }

  try {
    const patch = await repo.updateRow(table, { rowid }, data, originals);
    const message = Object.keys(patch).length === 0 ? NOTHING_TO_SAVE : "row updated";
    // Editing the identifier of a virtual table moves the row to another rowid.
    const isInPlace = await repo.hasRow(table, { rowid });
    return flashRedirect(isInPlace ? rowPath : `${ctx.prefix}/${table}`, "success", message);
  } catch (err) {
    if (!(err instanceof ConflictError)) throw err;
    return renderRowView(req, ctx, { data, originals });
  }
}

export async function rowViewDeleteRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  const table = decodeURIComponent(req.params.table);

  const tableInfo = await new SchemaIntrospector(ctx.db).getTable(table);
  const repo = new TableRepository(ctx.db);
  const rowid = await writableRowid(req, ctx, repo, tableInfo);

  const listPath = `${ctx.prefix}/${table}`;
  if (!(await repo.deleteRow(table, { rowid }))) {
    return flashRedirect(listPath, "warning", ALREADY_DELETED);
  }
  return flashRedirect(listPath, "success", "row deleted");
}
