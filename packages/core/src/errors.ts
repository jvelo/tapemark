/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

/**
 * Base error class for all tapemark errors.
 * Carries an HTTP status code and optional detail for logging.
 */
export class TapemarkError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly detail?: string,
  ) {
    super(message);
    this.name = "TapemarkError";
  }
}

export class NotFoundError extends TapemarkError {
  constructor(message: string, detail?: string) {
    super(404, message, detail);
    this.name = "NotFoundError";
  }
}

/** The row changed since the edit started, so nothing was written. */
export class ConflictError extends TapemarkError {
  constructor(
    /** Columns that hold neither their original nor the submitted value. Empty
     *  when the change is known only to have happened during the write. */
    public readonly columns: string[],
  ) {
    const names = columns.map((name) => `"${name}"`).join(", ");
    super(
      409,
      columns.length > 0
        ? `Not saved: ${names} changed since this form was opened`
        : "Not saved: the row changed during the save",
    );
    this.name = "ConflictError";
  }
}

export class ValidationError extends TapemarkError {
  constructor(message: string, detail?: string) {
    super(400, message, detail);
    this.name = "ValidationError";
  }
}
