/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { ValidationError } from "./errors";
import type { CellValue, Database } from "./types";

/** Rows after which a result stops. */
export const RESULT_ROW_CAP = 1000;

/** A SELECT that a user wrote, split around its `:name` parameters. */
export interface UserSelect {
  /** SQL text around the parameters, so one item longer than `params`. */
  parts: string[];
  /** Parameter names in order of appearance, with repeats. */
  params: string[];
}

export interface SelectResult {
  rows: Record<string, CellValue>[];
  /** Whether the query returns more than {@link RESULT_ROW_CAP} rows. */
  isCapped: boolean;
}

// Splits text where SQLite does. A doubled quote reads as two adjacent quoted
// runs. An unterminated quote or comment has no group of its own.
const TOKEN =
  /(?<space>[ \t\n\f\r]+|--[^\n]*|\/\*[^]*?\*\/)|(?<quoted>(?:'[^']*')+|(?:"[^"]*")+|(?:`[^`]*`)+|\[[^\]]*\])|:(?<param>[\w$\x80-\uffff]+)|(?<word>[\w\x80-\uffff][\w$\x80-\uffff]*)|\/\*|[^]/g;

// Reading `pragma_optimize` runs ANALYZE, so only pragmas that describe the
// schema pass. SQLite also accepts a table name in single quotes.
const FORBIDDEN_TABLE =
  /^pragma_(?!(?:table_list|table_x?info|index_list|index_x?info|foreign_key_list|foreign_key_check|database_list|function_list)$)/i;

// `optimize` rewrites an FTS3 or FTS4 index. `load_extension` runs native code.
const FORBIDDEN_FUNCTION = /^(?:optimize|load_extension)$/i;

/**
 * Parse a single SELECT, VALUES or WITH ... SELECT. Throws a ValidationError
 * for text that could write, or that could end the parentheses that
 * {@link runSelect} puts around it. SQLite reports every other mistake.
 */
export function parseSelect(sql: string): UserSelect {
  // SQLite stops at a NUL, and skips a byte order mark between two names.
  if (/[\0\uFEFF]/.test(sql)) {
    throw new ValidationError("Remove the NUL character or byte order mark");
  }

  const parts = [""];
  const params: string[] = [];
  let depth = 0;
  let previous = "";
  let hasStarted = false;
  let hasEnded = false;

  for (const { 0: text, groups = {} } of sql.matchAll(TOKEN)) {
    if (groups.space) {
      parts[parts.length - 1] += text;
      continue;
    }
    if (text === ";" && hasStarted) {
      hasEnded = true;
      continue;
    }
    if (hasEnded) throw new ValidationError("Only one statement can run at a time");
    if (!hasStarted && !/^(?:select|values|with)$/i.test(text)) {
      throw new ValidationError("Only SELECT, VALUES and WITH ... SELECT can run");
    }
    hasStarted = true;

    const name = groups.quoted ? text.slice(1, -1) : text;
    if (FORBIDDEN_TABLE.test(name)) throw new ValidationError(`${name} is not available`);
    if (text === "(") {
      depth++;
      if (FORBIDDEN_FUNCTION.test(previous)) {
        throw new ValidationError(`${previous}() is not available`);
      }
    }
    if (text === ")" && --depth < 0) throw new ValidationError('Unexpected ")"');
    if (/^(?:['"`[]|\/\*)$/.test(text)) {
      throw new ValidationError(`Unterminated ${text === "/*" ? "comment" : text}`);
    }
    if (/^[?@#$:]$/.test(text)) {
      throw new ValidationError(`Unexpected "${text}". Write parameters as :name`);
    }

    previous = name;
    if (groups.param) {
      params.push(groups.param);
      parts.push("");
      continue;
    }
    parts[parts.length - 1] += text;
  }

  if (!hasStarted) throw new ValidationError("The query is empty");
  return { parts, params };
}

/**
 * Run a parsed SELECT. `values` holds the text of each parameter by name.
 *
 * SQLite allows only a SELECT inside the parentheses of FROM. It also gives
 * duplicate column names a suffix there, so each keeps its own key in a row.
 */
export async function runSelect(
  db: Database,
  { parts, params }: UserSelect,
  values: Record<string, string>,
): Promise<SelectResult> {
  const binds = params.map((name) => values[name]);
  const query = parts.reduce(
    (sql, part, i) => sql + (isNumberText(binds[i - 1]) ? "(?+0)" : "?") + part,
  );
  const found = await db
    // The newline ends a trailing `--` comment.
    .prepare(`SELECT * FROM (${query}\n) LIMIT ${RESULT_ROW_CAP + 1}`)
    .bind(...binds)
    .all<Record<string, CellValue>>();
  return { rows: found.slice(0, RESULT_ROW_CAP), isCapped: found.length > RESULT_ROW_CAP };
}

/** Whether text is a number that SQLite writes the same way, unlike "007", so
 *  that it also equals the same text in a TEXT column. SQL converts it with
 *  `+0`, because drivers bind a JavaScript 5 as 5.0. */
function isNumberText(text: string): boolean {
  if (/^(?:0|-?[1-9]\d{0,18})$/.test(text)) {
    return BigInt.asIntN(64, BigInt(text)) === BigInt(text);
  }
  // SQLite writes 15 significant digits, and an exponent below 0.0001.
  return (
    /^-?(?:0|[1-9]\d*)\.\d*[1-9]$/.test(text) &&
    text.replace(/^-?0\.0*|\D/g, "").length <= 15 &&
    Math.abs(Number(text)) >= 1e-4
  );
}
