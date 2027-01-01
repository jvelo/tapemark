/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { SchemaIntrospector } from "./schema";
import { quoteIdentifier } from "./sql";
import { tableUrl } from "./url";
import { pickLabelColumn } from "./routes/lookup";
import type { CellValue, ColumnConfig, Database, ForeignKey, TableConfig, TapemarkContext } from "./types";

type VisibilityContext = Pick<TapemarkContext, "tableOptions" | "prefix">;

/** Table that a configured reference target leads to. The target is a table
 *  name or a path, with or without the mount prefix. */
function referenceTargetTable(target: string, prefix: string): string {
  try {
    const { pathname } = new URL(target, `http://localhost${prefix}/`);
    const path = pathname.startsWith(`${prefix}/`) ? pathname.slice(prefix.length) : pathname;
    return decodeURIComponent(path.split("/").find(Boolean) ?? "");
  } catch {
    return target;
  }
}

/** Returns a test for columns that point at a hidden table, through a foreign
 *  key or a configured reference target. */
function hiddenReferenceTest(foreignKeys: ForeignKey[], ctx: VisibilityContext) {
  const isHidden = (table: string) => !!ctx.tableOptions.get(table)?.hidden;
  const hiddenColumns = new Set(
    foreignKeys.filter((fk) => isHidden(fk.referencedTable)).flatMap((fk) => fk.columns),
  );
  return (column: string, config: ColumnConfig): boolean => {
    if (hiddenColumns.has(column)) return true;
    const target = config.options?.table;
    return typeof target === "string" &&
      (isHidden(target) || isHidden(referenceTargetTable(target, ctx.prefix)));
  };
}

/**
 * Drops foreign keys to hidden tables, along with the reference display of the
 * columns that point at one. Those columns then render as plain values and
 * inputs that reveal nothing about the hidden table.
 */
export function omitHiddenReferences(
  foreignKeys: ForeignKey[],
  tableConfig: TableConfig,
  ctx: VisibilityContext,
): { foreignKeys: ForeignKey[]; tableConfig: TableConfig } {
  const pointsAtHidden = hiddenReferenceTest(foreignKeys, ctx);
  const columns = { ...tableConfig.columns };
  for (const [name, cc] of Object.entries(columns)) {
    if (cc?.display === "reference" && pointsAtHidden(name, cc)) {
      columns[name] = { ...cc, display: undefined };
    }
  }

  return {
    foreignKeys: foreignKeys.filter((fk) => !ctx.tableOptions.get(fk.referencedTable)?.hidden),
    tableConfig: { ...tableConfig, columns },
  };
}

/** `rows`, with one row more for each key that none of them holds as a number.
 *  Labels are read by text, so '7' must not replace the label of a row with 7. */
export function withKeys(
  rows: Record<string, CellValue>[],
  column: string,
  keys: (string | null)[],
): Record<string, CellValue>[] {
  const isHeld = (key: string | null) =>
    rows.some((row) => {
      const value = Object.hasOwn(row, column) ? row[column] : null;
      return (typeof value === "number" || typeof value === "bigint") && String(value) === key;
    });
  return [...rows, ...keys.filter((key) => !isHeld(key)).map((key) => ({ [column]: key }))];
}

/** Label of a stored key, from a config of {@link resolveReferenceLabels}. */
export function referenceLabel(
  tableConfig: TableConfig,
  column: string,
  key: string,
): string | undefined {
  const labels = tableConfig.columns?.[column]?.options?._labels as
    | Record<string, string>
    | undefined;
  return labels && Object.hasOwn(labels, key) ? labels[key] : undefined;
}

/** Turn the table name in each configured reference into the URL of its page. */
async function linkReferenceTables(
  tableConfig: TableConfig,
  prefix: string,
  introspector: SchemaIntrospector,
): Promise<TableConfig> {
  const columns = { ...tableConfig.columns };
  let isChanged = false;
  for (const [name, cc] of Object.entries(columns)) {
    const target = cc?.options?.table;
    if (cc?.display !== "reference" || typeof target !== "string") continue;
    try {
      const table = (await introspector.getTable(target)).name;
      columns[name] = { ...cc, options: { ...cc.options, table: tableUrl(prefix, table) } };
      isChanged = true;
    } catch {
      // Not a table of this database. The display treats it as a URL.
    }
  }
  return isChanged ? { ...tableConfig, columns } : tableConfig;
}

/**
 * Splits off the column options that name a hidden table or its columns.
 * `tableConfig` is safe to show; `withheld` holds the removed options by column.
 */
export function withholdHiddenReferences(
  foreignKeys: ForeignKey[],
  tableConfig: TableConfig,
  ctx: VisibilityContext,
): { tableConfig: TableConfig; withheld: Map<string, Record<string, unknown>> } {
  const pointsAtHidden = hiddenReferenceTest(foreignKeys, ctx);
  const columns = { ...tableConfig.columns };
  const withheld = new Map<string, Record<string, unknown>>();
  for (const [name, cc] of Object.entries(columns)) {
    if (!cc?.options || !pointsAtHidden(name, cc)) continue;
    const { table, labelColumn, ...options } = cc.options;
    columns[name] = { ...cc, options };
    withheld.set(name, {
      ...(table !== undefined && { table }),
      ...(labelColumn !== undefined && { labelColumn }),
    });
  }
  return { tableConfig: { ...tableConfig, columns }, withheld };
}

/**
 * For each single-column FK, batch-resolve the referenced labels for all
 * values present in the given rows. Returns a new TableConfig with `_labels`
 * and `_refTable` injected into the column options, and with the `table` option
 * of every reference as a URL.
 */
export async function resolveReferenceLabels(
  db: Database,
  foreignKeys: ForeignKey[],
  rows: Record<string, CellValue>[],
  tableConfig: TableConfig,
  prefix: string,
  introspector: SchemaIntrospector = new SchemaIntrospector(db),
): Promise<TableConfig> {
  const linked = await linkReferenceTables(tableConfig, prefix, introspector);
  const singleColFks = foreignKeys.filter((fk) => fk.columns.length === 1);
  if (singleColFks.length === 0) return linked;

  const merged: TableConfig = { ...linked, columns: { ...linked.columns } };

  for (const fk of singleColFks) {
    const colName = fk.columns[0];
    const cc = merged.columns?.[colName];

    // Only resolve for columns that use reference display (explicit or auto)
    const isExplicitRef = cc?.display === "reference";
    const isAutoRef = !cc?.display;
    if (!isExplicitRef && !isAutoRef) continue;

    // Collect unique non-null FK values from the page
    const values = new Set<CellValue>();
    for (const row of rows) {
      const v = Object.hasOwn(row, colName) ? row[colName] : undefined;
      if (v !== null && v !== undefined && v !== "") values.add(v);
    }
    if (values.size === 0) continue;

    // Introspect the referenced table to find its label column
    let refTable;
    try {
      refTable = await introspector.getTable(fk.referencedTable);
    } catch {
      continue;
    }

    const labelColumnOverride = cc?.options?.labelColumn as string | undefined;
    if (labelColumnOverride !== undefined) {
      try {
        await introspector.assertColumn(fk.referencedTable, labelColumnOverride);
      } catch {
        continue;
      }
    }

    const labelColumn = labelColumnOverride ?? pickLabelColumn(refTable);
    const valueColumn = fk.referencedColumns[0];

    // Batch query
    const placeholders = [...values].map(() => "?").join(", ");
    const selectCols = [`${quoteIdentifier(valueColumn)} AS value`];
    if (labelColumn && labelColumn !== valueColumn) {
      selectCols.push(`${quoteIdentifier(labelColumn)} AS label`);
    }

    const sql = `SELECT ${selectCols.join(", ")} FROM ${quoteIdentifier(refTable.name)} WHERE ${quoteIdentifier(valueColumn)} IN (${placeholders})`;
    const refRows = await db
      .prepare(sql)
      .bind(...values)
      .all<{ value: unknown; label?: unknown }>();

    const labels: Record<string, string> = {};
    for (const r of refRows) {
      labels[String(r.value)] = r.label !== undefined ? String(r.label) : String(r.value);
    }

    merged.columns = merged.columns ?? {};
    merged.columns[colName] = {
      ...cc,
      display: cc?.display ?? "reference",
      options: {
        ...cc?.options,
        table: tableUrl(prefix, fk.referencedTable),
        _refTable: fk.referencedTable,
        _labels: labels,
      },
    };
  }

  return merged;
}
