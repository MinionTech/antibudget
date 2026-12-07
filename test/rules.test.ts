import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolvePaths } from "../src/config.js";
import { getOrCreateCategory, openDatabase } from "../src/db.js";
import { appendPayeeRule, parseRulesYaml } from "../src/rules.js";

test("parseRulesYaml rejects invalid regex", () => {
  assert.throws(
    () =>
      parseRulesYaml(`
rules:
  - category: X
    payee_regex: "[invalid"
`),
    /valid regular expression/,
  );
});

test("parseRulesYaml requires at least one matcher", () => {
  assert.throws(
    () =>
      parseRulesYaml(`
rules:
  - category: Empty
`),
    /at least one of/,
  );
});

test("getOrCreateCategory rejects empty names", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-cat-empty-"));
  const paths = resolvePaths({ home: tmpHome, createDirs: true });
  const db = openDatabase(paths.dbPath);
  assert.throws(() => getOrCreateCategory(db, "   "), /must not be empty/);
  db.close();
});

test("appendPayeeRule appends to existing rules.yaml preserving comments and existing rules", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-append-rule-"));
  try {
    const rulesPath = path.join(tmpHome, "rules.yaml");
    const initialYaml = `# Keep this comment\nrules:\n  - category: Groceries\n    payee_contains: WHOLE FOODS\n`;
    fs.writeFileSync(rulesPath, initialYaml, "utf8");

    const first = appendPayeeRule(rulesPath, {
      category: "Dining",
      payeeContains: "ACME CAFE",
    });
    assert.equal(first.added, true);
    assert.equal(first.alreadyExists, false);
    assert.equal(first.rulesCount, 2);

    const updated = fs.readFileSync(rulesPath, "utf8");
    assert.match(updated, /# Keep this comment/);
    const parsed = parseRulesYaml(updated);
    assert.equal(parsed.rules.length, 2);
    assert.equal(parsed.rules[0]?.category, "Groceries");
    assert.equal(parsed.rules[0]?.payeeContains, "WHOLE FOODS");
    assert.equal(parsed.rules[1]?.category, "Dining");
    assert.equal(parsed.rules[1]?.payeeContains, "ACME CAFE");

    const dup = appendPayeeRule(rulesPath, {
      category: "Dining",
      payeeContains: "acme cafe",
    });
    assert.equal(dup.added, false);
    assert.equal(dup.alreadyExists, true);
    assert.equal(dup.rulesCount, 2);

    const overlap = appendPayeeRule(rulesPath, {
      category: "Specialty",
      payeeContains: "WHOLE FOODS",
    });
    assert.equal(overlap.added, true);
    assert.equal(overlap.possibleOverlapCategory, "Groceries");

    const regexRulesPath = path.join(tmpHome, "regex-rules.yaml");
    fs.writeFileSync(
      regexRulesPath,
      `rules:\n  - category: Shopping\n    payee_regex: "(?i)amazon"\n  - category: Credit\n    amount_sign: credit\n`,
      "utf8",
    );
    const regexOverlap = appendPayeeRule(regexRulesPath, {
      category: "Books",
      payeeContains: "AMAZON MARKETPLACE",
    });
    assert.equal(regexOverlap.possibleOverlapCategory, "Shopping");

    const signOverlap = appendPayeeRule(regexRulesPath, {
      category: "Refunds",
      payeeContains: "LOCAL STORE",
    });
    assert.equal(signOverlap.possibleOverlapCategory, "Credit");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("appendPayeeRule creates rules.yaml when missing and rejects invalid existing YAML", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-append-rule-new-"));
  try {
    const freshPath = path.join(tmpHome, "fresh", "rules.yaml");
    const res = appendPayeeRule(freshPath, {
      category: "Transfers",
      payeeContains: "CC PAYMENT",
      markTransfer: true,
    });
    assert.equal(res.added, true);
    assert.equal(res.rulesCount, 1);
    const parsed = parseRulesYaml(fs.readFileSync(freshPath, "utf8"));
    assert.equal(parsed.rules[0]?.markTransfer, true);

    const brokenPath = path.join(tmpHome, "broken.yaml");
    fs.writeFileSync(brokenPath, "not_rules: []\n", "utf8");
    assert.throws(
      () => appendPayeeRule(brokenPath, { category: "Dining", payeeContains: "CAFE" }),
      /top-level rules/,
    );
    assert.equal(fs.readFileSync(brokenPath, "utf8"), "not_rules: []\n");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
