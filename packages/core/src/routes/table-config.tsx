/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { TapemarkLayout } from "../components/TapemarkLayout";
import { ConfigForm } from "../components/ConfigForm";
import { Flash } from "../components/Flash";
import { renderPage } from "../render";
import { SchemaIntrospector } from "../schema";
import { ConfigStore, orderColumns } from "../config";
import { withholdHiddenReferences } from "../references";
import { assertWritable } from "./guard";
import { flashRedirect, htmlResponse } from "./response";
import type {
  ColumnConfig,
  OptionSchema,
  TableConfig,
  TapemarkContext,
  TapemarkRequest,
  TapemarkResponse,
} from "../types";

export async function tableConfigRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  const table = decodeURIComponent(req.params.table);

  const introspector = new SchemaIntrospector(ctx.db);
  const tableInfo = await introspector.getTable(table);
  const configStore = new ConfigStore(ctx.db);
  const { tableConfig: config } = withholdHiddenReferences(
    tableInfo.foreignKeys, await configStore.getTableConfig(table), ctx,
  );

  const crumbs = [
    { label: "tables", href: ctx.prefix || "/" },
    { label: table, href: `${ctx.prefix}/${table}` },
    { label: "config" },
  ];

  const html = renderPage(
    <TapemarkLayout
      title={`${table} config`}
      prefix={ctx.prefix}
      name={ctx.name}
      symbol={ctx.symbol}
      siteUrl={ctx.siteUrl} siteName={ctx.siteName}
      crumbs={crumbs}
      scripts={ctx.scripts}
    >
      <Flash type={req.query.flash} message={req.query.msg} />
      <h2 class="tm-section-title">
        {table} — display config
      </h2>
      <ConfigForm
        table={table}
        prefix={ctx.prefix}
        columns={orderColumns(tableInfo.columns, config)}
        primaryKey={tableInfo.primaryKey}
        hasRowid={tableInfo.hasRowid}
        config={config}
        displayTypes={ctx.displayTypes}
      />
    </TapemarkLayout>,
  );

  return htmlResponse(html);
}

export async function tableConfigUpdateRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  const table = decodeURIComponent(req.params.table);
  assertWritable(table, ctx);

  const introspector = new SchemaIntrospector(ctx.db);
  const tableInfo = await introspector.getTable(table);
  const configStore = new ConfigStore(ctx.db);
  const existing = await configStore.getTableConfig(table);
  const { tableConfig: shown, withheld } = withholdHiddenReferences(tableInfo.foreignKeys, existing, ctx);

  // Preserve fields not represented in the form (e.g. `order`).
  const config: TableConfig = { columns: {} };
  if (existing.order) config.order = existing.order;

  if (req.body) {
    for (const col of tableInfo.columns) {
      const display: string =
        (req.body[`${col.name}__display`] as string) || "text";
      const label: string =
        (req.body[`${col.name}__label`] as string) || "";
      const hidden = !!req.body[`${col.name}__hidden`];
      const showOnCreate = !!req.body[`${col.name}__showOnCreate`];

      const cc: ColumnConfig = {};
      if (display !== "text") cc.display = display;
      if (label) cc.label = label;
      if (hidden) cc.hidden = true;
      if (showOnCreate) cc.showOnCreate = true;
      const previous = shown.columns?.[col.name];
      const isSameDisplay = display === (previous?.display ?? "text");
      const submitted = readOptions(
        req.body,
        `${col.name}__opt__`,
        ctx.displayTypes.get(display)?.schema,
        isSameDisplay ? previous?.options : undefined,
      );
      // The form cannot show withheld options, so blank means unchanged, not cleared.
      const keepWithheld = isSameDisplay && !submitted.table;
      const options = { ...(keepWithheld && withheld.get(col.name)), ...submitted };
      if (Object.keys(options).length > 0) cc.options = options;

      if (Object.keys(cc).length > 0) {
        config.columns![col.name] = cc;
      }
    }
  }

  // Clean empty columns object
  if (Object.keys(config.columns!).length === 0) {
    delete config.columns;
  }

  await configStore.setTableConfig(table, config);

  return flashRedirect(`${ctx.prefix}/${table}`, "success", "config saved");
}

/** Merge the submitted display options into `previous`, keeping only values that
 *  differ from the defaults. An option that the form did not submit keeps its
 *  value, because the inputs for options need JavaScript. */
function readOptions(
  body: NonNullable<TapemarkRequest["body"]>,
  fieldPrefix: string,
  schema: OptionSchema | undefined,
  previous: Record<string, unknown> = {},
): Record<string, unknown> {
  const options = { ...previous };
  for (const [name, { type, default: defaultValue }] of Object.entries(schema?.properties ?? {})) {
    // A checkbox follows a hidden "0", so the last value is the current one.
    const submitted = [body[fieldPrefix + name] ?? []].flat().at(-1);
    if (submitted === undefined) continue;

    const value =
      type === "boolean" ? submitted === "1" || submitted === "true"
      : type === "number" && submitted !== "" ? Number(submitted)
      : submitted;
    if (Number.isNaN(value)) continue;
    if (value === "" || value === defaultValue) delete options[name];
    else options[name] = value;
  }
  return options;
}
