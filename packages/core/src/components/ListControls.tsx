/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { visibleColumns } from "../config";
import {
  FILTER_OPS,
  listUrl,
  searchableColumns,
  type ListParams,
  type ListQuery,
} from "../list-query";
import type { Column, ForeignKey, TableConfig } from "../types";

/** Carries the state of a list through a form. */
export function ListParamInputs({ params }: { params: ListParams }) {
  return (
    <>
      {Object.entries(params).map(([name, value]) => (
        <input type="hidden" name={name} value={value} />
      ))}
    </>
  );
}

interface ListControlsProps {
  /** Path of the list. */
  action: string;
  columns: Column[];
  params: ListParams;
  tableConfig: TableConfig;
  foreignKeys: ForeignKey[];
}

/** Search box and filter form. Both are plain GET forms. */
export function ListControls({
  action,
  columns,
  params,
  tableConfig,
  foreignKeys,
}: ListControlsProps) {
  const visible = visibleColumns(columns, tableConfig);
  const { q, ...otherParams } = params;

  // Cells show the label of the referenced row, but a filter compares the key.
  const isReference = ({ name }: Column) =>
    tableConfig.columns?.[name]?.display === "reference" ||
    foreignKeys.some((fk) => fk.columns.includes(name));

  return (
    <search class="tm-list-controls">
      {searchableColumns(visible).length > 0 && (
        <form method="get" action={action}>
          <ListParamInputs params={otherParams} />
          <input type="search" name="q" value={q} placeholder="search…" aria-label="search text" />
        </form>
      )}
      <button type="button" class="tm-btn tm-menu-trigger" popovertarget="tm-filter">
        filter ▾
      </button>
      <div id="tm-filter" popover="auto" class="tm-menu">
        <form method="get" action={action} class="tm-filter-form">
          <ListParamInputs params={params} />
          <select name="column" aria-label="column" autofocus>
            {visible.map((col) => (
              <option value={col.name}>
                {tableConfig.columns?.[col.name]?.label || col.name}
                {isReference(col) && " (key)"}
              </option>
            ))}
          </select>
          <select name="op" aria-label="condition">
            {Object.entries(FILTER_OPS).map(([op, { label }]) => (
              <option value={op}>{label}</option>
            ))}
          </select>
          <input type="text" name="value" aria-label="value" placeholder="value" />
          <button type="submit" class="tm-btn tm-btn-primary">
            apply
          </button>
        </form>
      </div>
    </search>
  );
}

interface ActiveListQueryProps {
  action: string;
  query: ListQuery;
  params: ListParams;
  tableConfig: TableConfig;
}

/** The search, filters and sort in effect. Each one links to the list without it. */
export function ActiveListQuery({ action, query, params, tableConfig }: ActiveListQueryProps) {
  const label = ({ name }: Column) => tableConfig.columns?.[name]?.label || name;

  const items: { text: string; keys: string[] }[] = [];
  if (query.search) items.push({ text: `search: ${query.search}`, keys: ["q"] });
  for (const { column, op, value } of query.filters) {
    const operand = op === "null" || op === "notnull" ? "" : value || "(empty)";
    items.push({
      text: `${label(column)} ${FILTER_OPS[op].label} ${operand}`,
      keys: [`where.${column.name}.${op}`],
    });
  }
  if (query.sort) {
    const { column, isDescending } = query.sort;
    items.push({ text: `sort: ${label(column)} ${isDescending ? "↓" : "↑"}`, keys: ["sort", "dir"] });
  }
  if (items.length === 0) return null;

  const without = (keys: string[]) =>
    listUrl(action, Object.fromEntries(Object.entries(params).filter(([k]) => !keys.includes(k))));
  return (
    <div class="tm-active-query">
      {items.map(({ text, keys }) => (
        <a href={without(keys)} class="tm-btn tm-btn-sm" title={`remove ${text}`}>
          <span>{text}</span> ×
        </a>
      ))}
      {items.length > 1 && <a href={action}>clear all</a>}
    </div>
  );
}
