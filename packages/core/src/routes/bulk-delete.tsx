/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { TableRepository } from "../repository";
import { fireAfterDelete, flashForHookResult } from "../hooks";
import { assertWritable } from "./guard";
import { flashRedirect } from "./response";
import type { TapemarkContext, TapemarkRequest, TapemarkResponse } from "../types";

export async function bulkDeleteRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  const table = decodeURIComponent(req.params.table);
  assertWritable(table, ctx);
  const repo = new TableRepository(ctx.db);

  let pks: string[] = [];
  if (req.body) {
    const raw = req.body.pk;
    pks = Array.isArray(raw) ? raw : raw ? [raw] : [];
  }

  const { deleted, failures } = await repo.bulkDelete(table, pks);
  const page = (req.body?.page as string) || "1";
  const listPath = `${ctx.prefix}/${table}?page=${page}`;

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
