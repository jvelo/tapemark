/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { escapeHtml } from "../html";
import { describeBlob, isBlob } from "../cell";
import { builtinDisplayTypes } from "../display";
import { isActionVisibleFor } from "../hooks";
import { groupActions, menuSlug } from "../actions";
import { visibleColumns } from "../config";
import { listUrl, type ListParams } from "../list-query";
import { ColumnFilterMenu, ListParamInputs } from "./ListControls";
import type {
  CellValue,
  Column,
  ColumnConfig,
  DisplayType,
  ForeignKey,
  RowAction,
  TableConfig,
} from "../types";

interface DataTableProps {
  columns: Column[];
  primaryKey: string[];
  foreignKeys: ForeignKey[];
  /** Whether filter menus list the values of their column. */
  hasFacets: boolean;
  rows: Record<string, CellValue>[];
  /** Rowid of each row, where it has one. */
  rowids: (string | null)[];
  /** State of the list, which its links and forms keep. */
  params: ListParams;
  linkBase: string;
  encodePk: (row: Record<string, CellValue>) => string;
  tableConfig: TableConfig;
  displayTypes: Map<string, DisplayType>;
  page?: number;
  pageSize?: number;
  /** "table" enables edit links and bulk select; "view" enables read-only row links. */
  kind?: "table" | "view";
  /** Actions registered on this table; only those with `display.list: true` render here. */
  actions?: Record<string, RowAction>;
}

function renderCellContent(
  value: CellValue,
  config: ColumnConfig,
  displayTypes: Map<string, DisplayType>,
): string {
  if (value === null || value === undefined) {
    return '<span class="tm-cell-null">null</span>';
  }
  if (value === "") {
    return '<span class="tm-cell-empty">(empty)</span>';
  }

  const displayName = config.display || "text";
  const displayType = displayTypes.get(displayName);
  // Built-in types render text. A custom type may know how to show the bytes.
  if (isBlob(value) && (!displayType || displayType === builtinDisplayTypes[displayName])) {
    return `<span class="tm-cell-blob">${describeBlob(value)}</span>`;
  }
  if (displayType) {
    return displayType.render(value, config.options ?? {});
  }

  // Fallback: plain text truncation
  const str = String(value);
  const truncated = str.length > 80 ? str.slice(0, 80) + "…" : str;
  return escapeHtml(truncated);
}

export function DataTable({
  columns,
  primaryKey,
  foreignKeys,
  hasFacets,
  rows,
  rowids,
  params,
  linkBase,
  encodePk,
  tableConfig,
  displayTypes,
  page = 1,
  pageSize = 50,
  kind = "table",
  actions,
}: DataTableProps) {
  const pkSet = new Set(primaryKey);
  const hasPk = primaryKey.length > 0;
  const isView = kind === "view";

  const shownColumns = visibleColumns(columns, tableConfig);

  const sortUrl = (column: string) => {
    const { sort, dir, ...rest } = params;
    const isAscending = sort === column && dir !== "desc";
    return listUrl(linkBase, { ...rest, sort: column, ...(isAscending && { dir: "desc" }) });
  };
  // A row without a primary key is found by its rowid. Failing that, its
  // position identifies it, but only within the same list.
  const positionUrl = (index: number) => {
    const rowid = rowids[index];
    const path = `${linkBase}/_row/${(page - 1) * pageSize + index}`;
    return listUrl(path, rowid === null ? params : { rowid });
  };

  // Per-row actions exposed in the list view (opt-in via `display.list`).
  const tableActions = Object.entries(actions ?? {}).filter(([, a]) => a.display?.list === true);
  const hasTableActions = hasPk && !isView && tableActions.length > 0;

  // The header stays when nothing matches, so that the filters can be changed.
  if (rows.length === 0 && Object.keys(params).length === 0) {
    return <p class="tm-empty">empty table</p>;
  }

  const filterMenuId = (index: number) => `tm-filter-${index}`;
  const isFiltered = ({ name }: Column) =>
    Object.keys(params).some((key) => key.slice(0, key.lastIndexOf(".")) === `where.${name}`);

  return (
    <div class="tm-table-scroll">
    <form method="post" action={`${linkBase}/_bulk-delete`} id="tm-bulk-form">
      <input type="hidden" name="page" value={String(page)} />
      <ListParamInputs params={params} />
      <table>
        <thead>
          <tr>
            {shownColumns.map((col, index) => {
              const cc = tableConfig.columns?.[col.name];
              const isSorted = params.sort === col.name;
              const isDescending = params.dir === "desc";
              return (
                <th
                  class={pkSet.has(col.name) ? "tm-pk-col" : ""}
                  style={`anchor-name: --${filterMenuId(index)}`}
                  aria-sort={isSorted ? (isDescending ? "descending" : "ascending") : undefined}
                >
                  <a href={sortUrl(col.name)}>{cc?.label || col.name}</a>
                  {isSorted && <span aria-hidden="true">{isDescending ? " ↓" : " ↑"}</span>}
                  {pkSet.has(col.name) && " ●"}
                  <button
                    type="button"
                    class={`tm-filter-trigger${isFiltered(col) ? " is-active" : ""}`}
                    popovertarget={filterMenuId(index)}
                    aria-label={`filter ${cc?.label || col.name}`}
                  >
                    <svg class="tm-icon" viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M2 3h12L9.5 8.5v5l-3-1.5V8.5z" />
                    </svg>
                  </button>
                </th>
              );
            })}
            {hasTableActions && <th class="tm-row-action-col">actions</th>}
            {hasPk && !isView && (
              <th class="tm-select-col">
                <input type="checkbox" class="tm-row-select" id="tm-select-all" />
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const rowLink = hasPk && !isView
              ? `${linkBase}/${encodePk(row)}`
              : positionUrl(index);
            return (
              <tr>
                {shownColumns.map((col) => {
                  const val = row[col.name];
                  const cc = tableConfig.columns?.[col.name] ?? {};
                  const html = renderCellContent(val, cc, displayTypes);
                  return (
                    <td>
                      <a
                        href={rowLink}
                        dangerouslySetInnerHTML={{ __html: html }}
                      />
                    </td>
                  );
                })}
                {hasTableActions && (
                  <td class="tm-row-action-col">
                    {groupActions(
                      tableActions.filter(([, action]) => isActionVisibleFor(action, row)),
                    ).map((item, itemIndex) => {
                      if (item.kind === "single") {
                        return (
                          <button
                            type="submit"
                            form={`tm-act-${index}-${encodeURIComponent(item.name)}`}
                            class="tm-btn tm-btn-sm"
                          >
                            {item.action.label}
                          </button>
                        );
                      }
                      const menuId = `tm-menu-${index}-${itemIndex}-${menuSlug(item.label)}`;
                      return (
                        <>
                          <button
                            type="button"
                            class="tm-btn tm-btn-sm tm-menu-trigger"
                            popovertarget={menuId}
                          >
                            {item.label} ▾
                          </button>
                          <div id={menuId} popover="auto" class="tm-menu">
                            {item.entries.map(([name, action]) => (
                              <button
                                type="submit"
                                form={`tm-act-${index}-${encodeURIComponent(name)}`}
                                class="tm-btn tm-menu-item"
                              >
                                {action.label}
                              </button>
                            ))}
                          </div>
                        </>
                      );
                    })}
                  </td>
                )}
                {hasPk && !isView && (
                  <td class="tm-select-col">
                    <input
                      type="checkbox"
                      name="pk"
                      value={encodePk(row)}
                      class="tm-row-select"
                    />
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      {rows.length === 0 && <p class="tm-empty">no matching rows</p>}
    </form>
    {/* Outside the bulk-delete form, because HTML disallows nested forms. */}
    {shownColumns.map((col, index) => (
      <ColumnFilterMenu
        id={filterMenuId(index)}
        action={linkBase}
        column={col}
        label={tableConfig.columns?.[col.name]?.label || col.name}
        isReference={
          tableConfig.columns?.[col.name]?.display === "reference" ||
          foreignKeys.some((fk) => fk.columns.includes(col.name))
        }
        hasFacets={hasFacets}
        params={params}
      />
    ))}
    {/* Action forms live outside the bulk-delete form (HTML disallows
        nested forms); table buttons reach them via the `form="..."` attribute. */}
    {hasTableActions && rows.map((row, index) => {
      const pk = encodePk(row);
      return tableActions
        .filter(([, action]) => isActionVisibleFor(action, row))
        .map(([name]) => (
          <form
            method="post"
            action={`${linkBase}/${pk}/_action/${encodeURIComponent(name)}`}
            id={`tm-act-${index}-${encodeURIComponent(name)}`}
            class="tm-table-action-form"
          >
            <input type="hidden" name="_back" value="table" />
            <input type="hidden" name="page" value={String(page)} />
            <ListParamInputs params={params} />
          </form>
        ));
    })}
    </div>
  );
}
