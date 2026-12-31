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
import { ConflictError } from "../errors";
import { readRowEdit, type RowEdit } from "../row-edit";
import { SchemaIntrospector } from "../schema";
import { TableRepository, conflictingColumns, decodePk, encodePk } from "../repository";
import { ConfigStore, orderColumns } from "../config";
import { omitHiddenReferences } from "../references";
import { fireAfterDelete, fireAfterUpdate, flashForHookResult, isActionVisibleFor } from "../hooks";
import { groupActions, menuSlug } from "../actions";
import { assertWritable } from "./guard";
import { ALREADY_DELETED, NOTHING_TO_SAVE, flashRedirect, htmlResponse } from "./response";
import type { RowPatch, TapemarkContext, TapemarkRequest, TapemarkResponse } from "../types";

export async function rowDetailRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  return renderRowDetail(req, ctx);
}

async function renderRowDetail(
  req: TapemarkRequest,
  ctx: TapemarkContext,
  rejected?: RowEdit,
): Promise<TapemarkResponse> {
  const table = decodeURIComponent(req.params.table);
  const pkParam = req.params.pk; // raw; decodePk decodes each part

  const introspector = new SchemaIntrospector(ctx.db);
  const tableInfo = await introspector.getTable(table);
  const repo = new TableRepository(ctx.db);
  const configStore = new ConfigStore(ctx.db);
  const pkValues = decodePk(tableInfo.primaryKey, pkParam);
  const encodedPk = encodePk(tableInfo.primaryKey, pkValues);
  // Display label from the decoded values; `pkParam` is now the raw URL segment.
  const pkLabel = Object.values(pkValues).join(", ");
  const row = await repo.getRow(table, pkValues);
  const { foreignKeys, tableConfig } = omitHiddenReferences(
    tableInfo.foreignKeys, await configStore.getTableConfig(table), ctx,
  );

  const isView = tableInfo.kind === "view";
  const tableOpts = ctx.tableOptions.get(table);
  const isReadonly = isView || ctx.readonly || tableOpts?.readonly;
  const visibleActions = Object.entries(tableOpts?.actions ?? {}).filter(
    ([, action]) =>
      action.display?.detail !== false && isActionVisibleFor(action, row),
  );

  const conflicts = rejected
    ? conflictingColumns(tableInfo.columns, row, rejected)
    : [];

  const crumbs = [
    { label: "tables", href: ctx.prefix || "/" },
    { label: table, href: `${ctx.prefix}/${table}` },
    { label: pkLabel },
  ];

  const html = renderPage(
    <TapemarkLayout
      title={`${table} / ${pkLabel}`}
      prefix={ctx.prefix}
      name={ctx.name}
      symbol={ctx.symbol}
      siteUrl={ctx.siteUrl} siteName={ctx.siteName}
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
        action={`${ctx.prefix}/${table}/${encodedPk}`}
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
          <div class="tm-row-actions-form">
            <button type="submit" form="tm-edit-form" class="tm-btn tm-btn-primary">
              save
            </button>
          </div>
          <div class="tm-row-actions-row">
            {groupActions(visibleActions).map((item, index) => {
              if (item.kind === "single") {
                return (
                  <form
                    method="post"
                    action={`${ctx.prefix}/${table}/${encodedPk}/_action/${item.name}`}
                    class="tm-action-inline"
                  >
                    <button type="submit" class="tm-btn">
                      {item.action.label}
                    </button>
                  </form>
                );
              }
              const menuId = `tm-menu-${index}-${menuSlug(item.label)}`;
              return (
                <>
                  <button
                    type="button"
                    class="tm-btn tm-menu-trigger"
                    popovertarget={menuId}
                  >
                    {item.label} ▾
                  </button>
                  <div id={menuId} popover="auto" class="tm-menu">
                    {item.entries.map(([name, action]) => (
                      <form
                        method="post"
                        action={`${ctx.prefix}/${table}/${encodedPk}/_action/${name}`}
                        class="tm-action-inline"
                      >
                        <button type="submit" class="tm-btn tm-menu-item">
                          {action.label}
                        </button>
                      </form>
                    ))}
                  </div>
                </>
              );
            })}
            <form
              method="post"
              action={`${ctx.prefix}/${table}/${encodedPk}/delete`}
              class="tm-delete-inline"
            >
              <tm-confirm-button data-message={`delete row ${pkLabel}?`}>
                <button type="submit" class="tm-btn tm-btn-danger">
                  delete row
                </button>
              </tm-confirm-button>
            </form>
          </div>
        </div>
      )}
    </TapemarkLayout>,
  );

  return htmlResponse(html, rejected ? 409 : 200);
}

export async function rowUpdateRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  const table = decodeURIComponent(req.params.table);
  const pkParam = req.params.pk; // raw; decodePk decodes each part
  assertWritable(table, ctx);

  const introspector = new SchemaIntrospector(ctx.db);
  const tableInfo = await introspector.getTable(table);
  const repo = new TableRepository(ctx.db);
  const pkValues = decodePk(tableInfo.primaryKey, pkParam);

  const rowPath = `${ctx.prefix}/${table}/${encodePk(tableInfo.primaryKey, pkValues)}`;
  const { data, originals } = readRowEdit(req.body, tableInfo.columns);
  if (originals && Object.keys(data).length === 0) {
    return flashRedirect(rowPath, "success", NOTHING_TO_SAVE);
  }

  let patch: RowPatch;
  try {
    patch = await repo.updateRow(table, pkValues, data, originals);
  } catch (err) {
    if (!(err instanceof ConflictError)) throw err;
    return renderRowDetail(req, ctx, { data, originals });
  }
  if (Object.keys(patch).length === 0) {
    return flashRedirect(rowPath, "success", NOTHING_TO_SAVE);
  }

  const hookError = await fireAfterUpdate(table, pkValues, patch, ctx, req);
  const { flash, message } = flashForHookResult("row updated", hookError);

  return flashRedirect(rowPath, flash, message);
}

export async function rowDeleteRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  const table = decodeURIComponent(req.params.table);
  const pkParam = req.params.pk; // raw; decodePk decodes each part
  assertWritable(table, ctx);

  const introspector = new SchemaIntrospector(ctx.db);
  const tableInfo = await introspector.getTable(table);
  const repo = new TableRepository(ctx.db);
  const pkValues = decodePk(tableInfo.primaryKey, pkParam);

  if (!(await repo.deleteRow(table, pkValues))) {
    return flashRedirect(`${ctx.prefix}/${table}`, "warning", ALREADY_DELETED);
  }

  const hookError = await fireAfterDelete(table, pkValues, ctx, req);
  const { flash, message } = flashForHookResult("row deleted", hookError);

  return flashRedirect(`${ctx.prefix}/${table}`, flash, message);
}
