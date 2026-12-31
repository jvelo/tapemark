/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { formatRowCount } from "../sql";
import { listUrl, type ListParams } from "../list-query";
import type { RowResult } from "../types";

interface PaginationProps {
  result: RowResult;
  baseUrl: string;
  params: ListParams;
}

export function Pagination({ result, baseUrl, params }: PaginationProps) {
  const { page, pageSize, rows, total, isTotalCapped, hasNextPage } = result;
  if (page === 1 && !hasNextPage) return null;

  const from = (page - 1) * pageSize + 1;
  const to = from + rows.length - 1;
  const range = rows.length > 0 ? `${from}–${to}` : "0";
  // Past the cap, "of 10,000+" would contradict the range.
  const isPastCap = isTotalCapped && rows.length > 0 && to > total;

  return (
    <div class="tm-pager">
      {page > 1 && <a href={listUrl(baseUrl, params, page - 1)}>prev</a>}
      <span class="tm-pager-current">
        {isPastCap ? range : `${range} of ${formatRowCount(result)}`}
      </span>
      {hasNextPage && <a href={listUrl(baseUrl, params, page + 1)}>next</a>}
    </div>
  );
}
