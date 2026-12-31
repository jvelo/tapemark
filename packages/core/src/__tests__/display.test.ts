/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { describe, it, expect } from "vitest";
import { loadAsset } from "../assets/load";
import { builtinDisplayTypes, createDisplayTypeRegistry } from "../display";
import type { DisplayType } from "../types";

describe("builtinDisplayTypes", () => {
  it("includes all expected types", () => {
    const names = Object.keys(builtinDisplayTypes);
    expect(names).toEqual(
      expect.arrayContaining([
        "text", "image", "link", "json", "datetime", "color", "enum", "markdown", "uuid",
      ]),
    );
  });

  it("text truncates long strings", () => {
    const long = "a".repeat(100);
    const html = builtinDisplayTypes.text.render(long, { maxLength: 10 });
    expect(html).toBe("aaaaaaaaaa…");
  });

  it("text escapes HTML", () => {
    const html = builtinDisplayTypes.text.render("<script>alert(1)</script>", {});
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("image renders a tm-image-cell web component", () => {
    const html = builtinDisplayTypes.image.render("https://example.com/img.png", {});
    expect(html).toContain("<tm-image-cell");
    expect(html).toContain('data-src="https://example.com/img.png"');
    expect(html).toContain('data-height="48"');
    expect(html).toContain('data-preview="240"');
  });

  it("image returns empty for falsy value", () => {
    expect(builtinDisplayTypes.image.render("", {})).toBe("");
    expect(builtinDisplayTypes.image.render(null, {})).toBe("");
  });

  it("link renders an anchor tag", () => {
    const html = builtinDisplayTypes.link.render("https://example.com", {});
    expect(html).toContain("<a");
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('target="_blank"');
  });

  it.each([
    "http://example.com", "HTTPS://example.com", "mailto:a@example.com", "tel:+33123456789",
    "/posts/1", "posts/1", "../up", "?page=2", "#top", "//cdn.example.com/x",
  ])("link makes %j clickable", (url) => {
    expect(builtinDisplayTypes.link.render(url, {})).toContain("<a ");
  });

  it.each([
    "javascript:alert(1)", "JaVaScRiPt:alert(1)", " \t\n javascript:alert(1)", "\u0001javascript:alert(1)",
    "java\nscript:alert(1)", "java\tscript:alert(1)", "java\r\nscript:alert(1)", "javascript\n:alert(1)",
    "data:text/html,<script>alert(1)</script>", "vbscript:x", "blob:https://example.com/1",
    "file:///etc/passwd", "view-source:javascript:alert(1)", "http://[",
  ])("link renders %j as escaped text", (url) => {
    const html = builtinDisplayTypes.link.render(url, {});
    expect(html).not.toContain("<");
    expect(html).toBe(url.replaceAll("<", "&lt;").replaceAll(">", "&gt;"));
  });

  it("color and enum values cannot add CSS declarations", () => {
    const value = "red;position:fixed;inset:0";
    const color = builtinDisplayTypes.color.render(value, {});
    expect(color).toContain("--tm-swatch-color:redposition:fixedinset:0\"");
    const badge = builtinDisplayTypes.enum.render("a", { colors: { a: value } });
    expect(badge).toContain("--tm-enum-color:redposition:fixedinset:0\"");
  });

  it("color and enum values are only used where CSS accepts nothing but a color", () => {
    const css = loadAsset("tapemark.css");
    const uses = css.match(/[a-z-]+: var\(--tm-(swatch|enum)-color/g);
    expect(uses).toEqual([
      "background-color: var(--tm-swatch-color",
      "background-color: var(--tm-enum-color",
    ]);
  });

  it("numeric options from a crafted config cannot inject markup", () => {
    const evil = '"><script>alert(1)</script>';
    expect(builtinDisplayTypes.image.render("/a.png", { height: evil, maxPreview: evil })).not.toContain("<script");
    expect(builtinDisplayTypes.color.render("red", { swatchSize: evil })).not.toContain("<script");
  });

  it("enum renders a value named like an inherited property", () => {
    expect(builtinDisplayTypes.enum.render("constructor", {})).toContain(">constructor</span>");
  });

  it("json formats valid JSON", () => {
    const html = builtinDisplayTypes.json.render('{"key":"value"}', {});
    expect(html).toContain("<code");
    expect(html).toContain("key");
  });

  it("json handles invalid JSON gracefully", () => {
    const html = builtinDisplayTypes.json.render("not json", {});
    expect(html).toContain("not json");
  });

  it("color renders a swatch", () => {
    const html = builtinDisplayTypes.color.render("#ff0000", {});
    expect(html).toContain("tm-swatch");
    expect(html).toContain("#ff0000");
  });

  it("enum renders a badge", () => {
    const html = builtinDisplayTypes.enum.render("active", {
      colors: { active: "#4a4" },
    });
    expect(html).toContain("tm-cell-enum");
    expect(html).toContain("#4a4");
  });

  it("uuid renders a monospace code cell", () => {
    const html = builtinDisplayTypes.uuid.render("df123ad0-ff54-4a87-bce3-488186567e63", {});
    expect(html).toContain('class="tm-cell-uuid"');
    expect(html).toContain("df123ad0-ff54-4a87-bce3-488186567e63");
    expect(html).toMatch(/^<code/);
  });

  it("uuid truncates when the option is set", () => {
    const html = builtinDisplayTypes.uuid.render("df123ad0-ff54-4a87-bce3-488186567e63", { truncate: 8 });
    expect(html).toContain("df123ad0…");
    expect(html).not.toContain("488186567e63");
  });

  it("uuid returns empty for falsy value", () => {
    expect(builtinDisplayTypes.uuid.render("", {})).toBe("");
    expect(builtinDisplayTypes.uuid.render(null, {})).toBe("");
  });

  it("each type has a valid schema", () => {
    for (const type of Object.values(builtinDisplayTypes)) {
      expect(type.schema.type).toBe("object");
      expect(type.schema.properties).toBeDefined();
    }
  });

  describe("reference", () => {
    it("links to the referenced row", () => {
      const html = builtinDisplayTypes.reference.render("42", { table: "/author" });
      expect(html).toBe('<a href="/author/42" class="tm-cell-ref">42</a>');
    });

    it("URL-encodes a value containing path-special characters", () => {
      const html = builtinDisplayTypes.reference.render("person/1", { table: "/author" });
      expect(html).toContain('href="/author/person%2F1"');
      expect(html).toContain(">person/1</a>");
    });

    it("encodes the value but keeps a provided label", () => {
      const html = builtinDisplayTypes.reference.render("person/1", {
        table: "/author",
        _labels: { "person/1": "Ada" },
      });
      expect(html).toContain('href="/author/person%2F1"');
      expect(html).toContain(">Ada</a>");
    });

    it("renders just the label when the table is a script URL", () => {
      expect(builtinDisplayTypes.reference.render("1", { table: "javascript:alert(1)//" })).toBe("1");
    });

    it("renders just the label when no table is configured", () => {
      expect(builtinDisplayTypes.reference.render("person/1", {})).toBe("person/1");
    });
  });
});

describe("createDisplayTypeRegistry", () => {
  it("includes all builtins", () => {
    const registry = createDisplayTypeRegistry();
    expect(registry.size).toBeGreaterThanOrEqual(10);
    expect(registry.has("text")).toBe(true);
    expect(registry.has("image")).toBe(true);
    expect(registry.has("uuid")).toBe(true);
  });

  it("merges custom types", () => {
    const custom: DisplayType = {
      name: "custom",
      description: "A custom type",
      schema: { type: "object", properties: {} },
      render: (v) => String(v),
    };
    const registry = createDisplayTypeRegistry({ custom });
    expect(registry.has("custom")).toBe(true);
    expect(registry.has("text")).toBe(true); // builtins still there
  });

  it("custom types can override builtins", () => {
    const override: DisplayType = {
      name: "text",
      description: "Override",
      schema: { type: "object", properties: {} },
      render: () => "overridden",
    };
    const registry = createDisplayTypeRegistry({ text: override });
    expect(registry.get("text")!.render("x", {})).toBe("overridden");
  });
});
