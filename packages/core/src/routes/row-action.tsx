/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { NotFoundError } from "../errors";
import { decodePk, encodePk } from "../repository";
import { runAction } from "../hooks";
import { listUrl, pickListParams } from "../list-query";
import { tableUrl } from "../url";
import { assertWritable } from "./guard";
import { flashRedirect } from "./response";
import type { TapemarkContext, TapemarkRequest, TapemarkResponse } from "../types";

export async function rowActionRoute(
  req: TapemarkRequest,
  ctx: TapemarkContext,
): Promise<TapemarkResponse> {
  assertWritable(decodeURIComponent(req.params.table), ctx);
  const tableInfo = await ctx.schema.getTable(decodeURIComponent(req.params.table));
  const table = tableInfo.name;
  const pkParam = req.params.pk; // raw; decodePk decodes each part
  const actionName = decodeURIComponent(req.params.actionName);

  const action = ctx.tableOptions.get(table)?.actions?.[actionName];
  if (!action) {
    throw new NotFoundError(
      `Action "${actionName}" is not registered on "${table}"`,
    );
  }

  const pkValues = decodePk(tableInfo.primaryKey, pkParam);

  const { flash, message } = await runAction(table, actionName, pkValues, ctx, req);

  // List-view forms send `_back=table` with the state of the list, so we
  // return them there, not to the detail page.
  const backToTable = req.body?._back === "table";
  const target = backToTable
    ? listUrl(
        tableUrl(ctx.prefix, table),
        pickListParams(req.body),
        parseInt(String(req.body?.page), 10) || 1,
      )
    : `${tableUrl(ctx.prefix, table)}/${encodePk(tableInfo.primaryKey, pkValues)}`;

  return flashRedirect(target, flash, message);
}
