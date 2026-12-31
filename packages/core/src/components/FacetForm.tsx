/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { decodeValues, encodeValues, type ListParams } from "../list-query";
import { ListParamInputs } from "./ListControls";
import type { FacetValue } from "../repository";
import type { Column } from "../types";

interface FacetFormProps {
  /** Path of the list. */
  action: string;
  column: Column;
  params: ListParams;
  values: FacetValue[];
  /** Whether the column has more values than `values`. */
  hasMore: boolean;
  /** Label of a value that is the key of a referenced row. */
  labelOf: (key: string) => string | undefined;
}

/** Checkboxes that select the values of one column. */
export function FacetForm({ action, column, params, values, hasMore, labelOf }: FacetFormProps) {
  const { [`where.${column.name}.in`]: current, ...otherParams } = params;
  const selected = new Set(
    current === undefined ? [] : decodeValues(current).map((v) => encodeValues([v])),
  );

  const counts = new Map<string, number>();
  for (const { value, count } of values) {
    // A filter does not tell the number 1 from the text '1', so they are one option.
    const token = encodeValues([value === null ? null : String(value)]);
    counts.set(token, (counts.get(token) ?? 0) + count);
  }
  // A selected value may no longer be common, or match no row at all.
  const others = [...selected].filter((token) => !counts.has(token));
  const options = [...others, ...counts.keys()].map((token) => ({
    token,
    value: decodeValues(token)[0],
    count: counts.get(token),
  }));
  // Selected values come first, because the filter menu shows a part of the list.
  options.sort((a, b) => Number(selected.has(b.token)) - Number(selected.has(a.token)));

  return (
    <form method="get" action={action} class="tm-facets">
      <ListParamInputs params={otherParams} />
      <input type="hidden" name="column" value={column.name} />
      <input type="hidden" name="op" value="in" />
      {options.length === 0 && <p class="tm-empty">no values</p>}
      <ul>
        {options.map(({ token, value, count }, index) => (
          <li>
            <label>
              {/* Each name differs, because a request holds one value per name. */}
              <input
                type="checkbox"
                name={`pick.${index}`}
                value={token}
                checked={selected.has(token)}
              />
              <span class="tm-facet-value" title={value ?? undefined}>
                {value === null
                  ? <span class="tm-cell-null">null</span>
                  : labelOf(value) || value || <span class="tm-cell-empty">(empty)</span>}
              </span>
              {count !== undefined && <span class="tm-facet-count">{count.toLocaleString("en")}</span>}
            </label>
          </li>
        ))}
      </ul>
      {options.length > 0 && (
        <div class="tm-facets-footer">
          <span>{hasMore && `${values.length} most common`}</span>
          <button type="submit" class="tm-btn tm-btn-primary">apply selection</button>
        </div>
      )}
    </form>
  );
}
