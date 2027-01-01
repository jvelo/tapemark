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
  filterKeys,
  listUrl,
  searchableColumns,
  type ListParams,
  type ListQuery,
} from "../list-query";
import type { Column, TableConfig } from "../types";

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

interface SearchBoxProps {
  /** Path of the list. */
  action: string;
  columns: Column[];
  params: ListParams;
  tableConfig: TableConfig;
}

export function SearchBox({ action, columns, params, tableConfig }: SearchBoxProps) {
  if (searchableColumns(visibleColumns(columns, tableConfig)).length === 0) return null;
  const { q, ...otherParams } = params;
  return (
    <search class="tm-search">
      <form method="get" action={action}>
        <ListParamInputs params={otherParams} />
        <svg class="tm-icon" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="7" cy="7" r="4.5" />
          <path d="M10.5 10.5 14 14" />
        </svg>
        <input type="search" name="q" value={q} placeholder="search" aria-label="search text" />
        {q && <a href={listUrl(action, otherParams)} aria-label="clear search">×</a>}
      </form>
    </search>
  );
}

interface ColumnFilterMenuProps {
  /** Id that the button opening the menu refers to. The column header is the
   *  CSS anchor of the same name. */
  id: string;
  /** Path of the list. */
  action: string;
  column: Column;
  label: string;
  /** Whether cells show the label of a referenced row. A filter compares its key. */
  isReference: boolean;
  /** Whether the menu lists the values of the column. */
  hasFacets: boolean;
  params: ListParams;
}

/** Popover that adds a condition on one column. */
export function ColumnFilterMenu({
  id,
  action,
  column,
  label,
  isReference,
  hasFacets,
  params,
}: ColumnFilterMenuProps) {
  const defaultOp = column.affinity === "text" && !isReference ? "contains" : "eq";
  return (
    <div id={id} popover="auto" class="tm-menu" style={`position-anchor: --${id}`}>
      <form method="get" action={action} class="tm-filter-form">
        <ListParamInputs params={params} />
        <input type="hidden" name="column" value={column.name} />
        <select name="op" aria-label={`condition on ${label}`}>
          {/* The text field holds one value, so it cannot offer `in`. */}
          {Object.entries(FILTER_OPS).filter(([op]) => op !== "in").map(([op, { label: opLabel }]) => (
            <option value={op} selected={op === defaultOp}>{opLabel}</option>
          ))}
        </select>
        <input
          type="text"
          name="value"
          aria-label={`value of ${label}`}
          placeholder={isReference ? "key" : "value"}
          autofocus
        />
        <button type="submit" class="tm-btn tm-btn-primary">
          apply
        </button>
      </form>
      {hasFacets && (
        <tm-facets>
          <a href={listUrl(`${action}/_facet/values`, { ...params, column: column.name })}>show values</a>
        </tm-facets>
      )}
    </div>
  );
}

interface ActiveListQueryProps {
  action: string;
  query: ListQuery;
  params: ListParams;
  tableConfig: TableConfig;
  /** Label of a key that a filter compares, if it is the key of a referenced row. */
  labelOf: (column: Column, key: string) => string | undefined;
}

/** The filters and sort in effect. Each one links to the list without it. */
export function ActiveListQuery({
  action,
  query,
  params,
  tableConfig,
  labelOf,
}: ActiveListQueryProps) {
  const label = ({ name }: Column) => tableConfig.columns?.[name]?.label || name;

  const items: { text: string; keys: string[] }[] = [];
  for (const { column, op, value } of query.filters) {
    const keys = filterKeys({ column, op, value });
    const values = keys.length > 0 ? keys : [value];
    const operand = op === "null" || op === "notnull"
      ? ""
      : values.map((v) => (v === null ? "null" : (keys.length > 0 && labelOf(column, v)) || v || "(empty)")).join(", ");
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
    <>
      {items.map(({ text, keys }) => (
        <a href={without(keys)} class="tm-btn tm-btn-sm" title={`remove ${text}`}>
          <span>{text}</span> ×
        </a>
      ))}
      {(items.length > 1 || query.search) && <a href={action}>clear all</a>}
    </>
  );
}
