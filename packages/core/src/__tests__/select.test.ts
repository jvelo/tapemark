/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { describe, it, expect } from "vitest";
import { parseSelect } from "../select";

describe("parseSelect", () => {
  it.each([
    "SELECT 1",
    "values (1), (2)",
    "WITH t(x) AS (SELECT 1) SELECT x FROM t",
    "-- note\nSELECT 1 -- done",
    "SELECT '' AS x, ''",
    "/* a ) b ; */ SELECT 1 /**/",
    "SELECT ')', ';', '--', '/*', 'it''s :x ?'",
    'SELECT 1 AS ")", 2 AS [;)(], 3 AS `a``)`, 4 AS "a""?"',
    "SELECT x'00ff', a$b, é, 1.5e-3, '{}' ->> '$.a'",
    "SELECT optimize FROM pragma_table_info('users')",
  ])("keeps %j as it is", (sql) => {
    expect(parseSelect(sql)).toEqual({ parts: [sql], params: [] });
  });

  it("drops semicolons at the end", () => {
    expect(parseSelect("SELECT 1; ; -- done").parts.join("")).toBe("SELECT 1  -- done");
  });

  it("splits the text around parameters", () => {
    expect(parseSelect("SELECT :a, ':b' /* :c */ WHERE x=:a AND y=(:été)")).toEqual({
      parts: ["SELECT ", ", ':b' /* :c */ WHERE x=", " AND y=(", ")"],
      params: ["a", "a", "été"],
    });
  });

  it.each([
    ["", "empty"],
    [" -- only a comment", "empty"],
    ["users", "Only SELECT"],
    ["; SELECT 1", "Only SELECT"],
    ["SELECT 1; SELECT 2", "one statement"],
    ["SELECT 1) , (SELECT 2", 'Unexpected ")"'],
    ["SELECT 'a''b", "Unterminated"],
    ['SELECT "a', "Unterminated"],
    ["SELECT `a", "Unterminated"],
    ["SELECT [a", "Unterminated"],
    ["SELECT 1 /* a", "Unterminated"],
    ["SELECT 1 /*/", "Unterminated"],
    ["SELECT ?1", "Unexpected"],
    ["SELECT @a", "Unexpected"],
    ["SELECT $a", "Unexpected"],
    ["SELECT #a", "Unexpected"],
    ["SELECT :a::b", "Unexpected"],
  ])("rejects %j", (sql, message) => {
    expect(() => parseSelect(sql)).toThrow(message);
  });
});
