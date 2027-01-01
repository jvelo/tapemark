/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { FacetForm } from "../components/FacetForm";
import { TapemarkLayout } from "../components/TapemarkLayout";
import { ConfigStore, visibleColumns } from "../config";
import { NotFoundError } from "../errors";
import { filterKeys, MAX_FILTER_VALUES, parseListQuery } from "../list-query";
import {
  omitHiddenReferences,
  referenceLabel,
  resolveReferenceLabels,
  withKeys,
} from "../references";
import { renderPage } from "../render";
import { TableRepository } from "../repository";
import { tableUrl } from "../url";
import { htmlResponse } from "./response";
import type { TapemarkContext, TapemarkRequest, TapemarkResponse } from "../types";

/** The most common values of a column. A page of its own without JavaScript;
 *  `<tm-facets>` shows its form in the filter menu of the column. */
export async function facetRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  const tableInfo = await ctx.schema.getTable(decodeURIComponent(req.params.table));
  const table = tableInfo.name;
  if (ctx.tableOptions.get(table)?.facets === false) throw new NotFoundError("Facets are disabled");
  const tableConfig = await new ConfigStore(ctx.db).getTableConfig(table);
  const columns = visibleColumns(tableInfo.columns, tableConfig);
  const column = columns.find((c) => c.name === req.query.column);
  if (!column) throw new NotFoundError("Column not found");

  const { query, params } = parseListQuery(req.query, columns);
  const { values, hasMore } = await new TableRepository(ctx.db, ctx.schema).getFacets(
    table, column.name, query, MAX_FILTER_VALUES,
  );

  const selected = query.filters.filter((f) => f.column === column).flatMap(filterKeys);
  const visible = omitHiddenReferences(tableInfo.foreignKeys, tableConfig, ctx);
  const labels = await resolveReferenceLabels(
    ctx.db,
    visible.foreignKeys.filter((fk) => fk.columns.includes(column.name)),
    withKeys(values.map((v) => ({ [column.name]: v.value })), column.name, selected),
    visible.tableConfig,
    ctx.prefix,
    ctx.schema,
  );

  const tablePath = tableUrl(ctx.prefix, table);
  const label = tableConfig.columns?.[column.name]?.label || column.name;
  return htmlResponse(renderPage(
    <TapemarkLayout
      title={`${label} — ${table}`}
      prefix={ctx.prefix}
      name={ctx.name}
      symbol={ctx.symbol}
      siteUrl={ctx.siteUrl} siteName={ctx.siteName}
      crumbs={[
        { label: "tables", href: ctx.prefix || "/" },
        { label: table, href: tablePath },
        { label },
      ]}
      scripts={ctx.scripts}
    >
      <h2 class="tm-section-title">{label}</h2>
      <FacetForm
        action={tablePath}
        column={column}
        params={params}
        values={values}
        hasMore={hasMore}
        labelOf={(key) => referenceLabel(labels, column.name, key)}
      />
    </TapemarkLayout>,
  ));
}
