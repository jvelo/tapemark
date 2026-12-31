/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { SchemaIntrospector } from "./schema";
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
 * and `_refTable` injected into the column options.
 */
export async function resolveReferenceLabels(
  db: Database,
  foreignKeys: ForeignKey[],
  rows: Record<string, CellValue>[],
  tableConfig: TableConfig,
  prefix: string,
): Promise<TableConfig> {
  const singleColFks = foreignKeys.filter((fk) => fk.columns.length === 1);
  if (singleColFks.length === 0) return tableConfig;

  const introspector = new SchemaIntrospector(db);
  const merged: TableConfig = {
    ...tableConfig,
    columns: { ...tableConfig.columns },
  };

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
      const v = row[colName];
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
    const selectCols = [`"${valueColumn}" as value`];
    if (labelColumn && labelColumn !== valueColumn) {
      selectCols.push(`"${labelColumn}" as label`);
    }

    const sql = `SELECT ${selectCols.join(", ")} FROM "${fk.referencedTable}" WHERE "${valueColumn}" IN (${placeholders})`;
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
        table: `${prefix}/${fk.referencedTable}`,
        _refTable: fk.referencedTable,
        _labels: labels,
      },
    };
  }

  return merged;
}
