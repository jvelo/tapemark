/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { TableRepository } from "../repository";
import { fireAfterDelete, flashForHookResult } from "../hooks";
import { listUrl, pickListParams } from "../list-query";
import { tableUrl } from "../url";
import { assertWritable } from "./guard";
import { flashRedirect } from "./response";
import type { TapemarkContext, TapemarkRequest, TapemarkResponse } from "../types";

export async function bulkDeleteRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  assertWritable(decodeURIComponent(req.params.table), ctx);
  const { name: table } = await ctx.schema.getTable(decodeURIComponent(req.params.table));
  const repo = new TableRepository(ctx.db, ctx.schema);

  let pks: string[] = [];
  if (req.body) {
    const raw = req.body.pk;
    pks = Array.isArray(raw) ? raw : raw ? [raw] : [];
  }

  const { deleted, failures } = await repo.bulkDelete(table, pks);
  const page = parseInt(String(req.body?.page), 10) || 1;
  const listPath = listUrl(tableUrl(ctx.prefix, table), pickListParams(req.body), page);

  const hookErrors = new Set<string>();
  for (const pkValues of deleted) {
    const hookError = await fireAfterDelete(table, pkValues, ctx, req);
    if (hookError) hookErrors.add(hookError);
  }

  const summary = `${deleted.length} row${deleted.length === 1 ? "" : "s"} deleted`;
  const { flash, message } = flashForHookResult(
    failures.length === 0
      ? summary
      : `${summary}, ${failures.length} failed: ${[...new Set(failures)].join("; ")}`,
    [...hookErrors].join("; ") || null,
  );
  return flashRedirect(listPath, failures.length > 0 ? "error" : flash, message);
}
