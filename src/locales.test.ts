import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

type Catalog = Record<string, string>;

function loadCatalog(id: string): Catalog {
  const parsed: unknown = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "gui", "locales", `${id}.json`), "utf8"),
  );
  assert.equal(typeof parsed, "object", `gui/locales/${id}.json must be an object`);
  assert.ok(parsed !== null, `gui/locales/${id}.json must not be null`);
  return parsed as Catalog;
}

const PLURAL_CATEGORIES = ["zero", "one", "two", "few", "many", "other"] as const;

function placeholders(value: string): string[] {
  const names = new Set<string>();
  for (const match of value.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)) {
    names.add(match[1] ?? "");
  }
  return [...names].sort();
}

test("locales: en, es and de have identical key sets", () => {
  const en = loadCatalog("en");
  const es = loadCatalog("es");
  const de = loadCatalog("de");
  assert.ok(Object.keys(en).length > 0, "en catalog must not be empty");
  assert.deepEqual(Object.keys(es).sort(), Object.keys(en).sort(), "es keys must match en");
  assert.deepEqual(Object.keys(de).sort(), Object.keys(en).sort(), "de keys must match en");
});

test("locales: every value is a non-empty string and none is just the key", () => {
  for (const id of ["en", "es", "de"]) {
    const catalog = loadCatalog(id);
    for (const [key, value] of Object.entries(catalog)) {
      assert.equal(typeof value, "string", `${id}:${key} must be a string`);
      assert.ok(value.trim().length > 0, `${id}:${key} must not be empty`);
      assert.notEqual(value, key, `${id}:${key} must be translated, not the key itself`);
    }
  }
});

test("locales: placeholder sets are identical across en, es and de for every key", () => {
  const en = loadCatalog("en");
  const es = loadCatalog("es");
  const de = loadCatalog("de");
  for (const key of Object.keys(en)) {
    assert.deepEqual(
      placeholders(es[key] ?? ""),
      placeholders(en[key] ?? ""),
      `es:${key} placeholder set must match en`,
    );
    assert.deepEqual(
      placeholders(de[key] ?? ""),
      placeholders(en[key] ?? ""),
      `de:${key} placeholder set must match en`,
    );
  }
});

test("locales: every plural family has an .other form and matching placeholders", () => {
  for (const id of ["en", "es", "de"]) {
    const catalog = loadCatalog(id);
    const families = new Set<string>();
    for (const key of Object.keys(catalog)) {
      for (const category of PLURAL_CATEGORIES) {
        if (key.endsWith(`.${category}`)) families.add(key.slice(0, -(category.length + 1)));
      }
    }
    assert.ok(families.size > 0, `${id} must define plural families`);
    for (const family of families) {
      assert.ok(
        `${family}.other` in catalog,
        `${id}:${family}.other is required as the plural fallback`,
      );
      const expected = placeholders(catalog[`${family}.other`] ?? "");
      for (const category of PLURAL_CATEGORIES) {
        const variant = `${family}.${category}`;
        if (variant in catalog) {
          // `.one` forms may hardcode "1" and drop the count placeholder;
          // every placeholder a variant uses must still exist in `.other`.
          for (const name of placeholders(catalog[variant] ?? "")) {
            assert.ok(
              expected.includes(name),
              `${id}:${variant} uses placeholder {{${name}}} missing from ${family}.other`,
            );
          }
        }
      }
    }
  }
});
