import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolvePaths } from "../src/config.js";
import { countTransactions, listAccountBalances, openDatabase } from "../src/db.js";
import { ingestOfxPaths, listOfxFiles, expandTilde, resolveIngestUserPath, pathContainsGlob } from "../src/ingest.js";
import { parseOfxContent, parseOfxFile, parseOfxStatements, ofxAmountToCents } from "../src/ofx.js";

const repoRoot = path.join(import.meta.dirname, "..", "..");
const fixturePath = path.join(repoRoot, "fixtures", "sample.ofx");

test("parseOfxFile extracts account, balance, and transactions", () => {
  const parsed = parseOfxFile(fixturePath);
  assert.equal(parsed.account.acctId, "checking-synth-001");
  assert.equal(parsed.account.ledgerBalanceCents, 152_344);
  assert.equal(parsed.transactions.length, 5);
  const amazon = parsed.transactions.find((t) => t.payee?.includes("AMAZON"));
  assert.ok(amazon);
  assert.equal(amazon.amountCents, -8999);
});

test("parseOfxFile handles OFX 2 XML exports", () => {
  const xmlFixture = path.join(repoRoot, "fixtures", "sample-v2.ofx");
  const parsed = parseOfxFile(xmlFixture);
  assert.equal(parsed.account.acctId, "card-synth-4242");
  assert.equal(parsed.account.ledgerBalanceCents, -31_550);
  assert.equal(parsed.transactions.length, 1);
  assert.equal(parsed.transactions[0].payee, "COFFEE SHOP");
});

test("ofxAmountToCents treats decimal comma as cents separator", () => {
  assert.equal(ofxAmountToCents("12,50"), 1250);
  assert.equal(ofxAmountToCents("-12,50"), -1250);
  assert.equal(ofxAmountToCents("1.234,56"), 123_456);
  assert.equal(ofxAmountToCents("1,234.56"), 123_456);
});

test("parseOfxContent rejects multiple ACCTID values", () => {
  assert.throws(
    () =>
      parseOfxContent(`<OFX><ACCTID>a</ACCTID><ACCTID>b</ACCTID></OFX>`),
    /multiple ACCTID/,
  );
});

test("expandTilde maps ~ and ~/ to the user home directory", () => {
  const home = os.homedir();
  assert.equal(expandTilde("~"), home);
  assert.equal(expandTilde("~/Documents"), path.join(home, "Documents"));
});

test("pathContainsGlob detects wildcards and character classes", () => {
  assert.equal(pathContainsGlob("~/Downloads/*.qfx"), true);
  assert.equal(pathContainsGlob("exports[12].ofx"), true);
});

test("ingest uses existing bracketed filenames as literal paths, not globs", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-ingest-bracket-"));
  const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-bracket-file-"));
  try {
    const paths = resolvePaths({ home: tmpHome, createDirs: true });
    const bracketFile = path.join(exportDir, "Statement [1].ofx");
    fs.copyFileSync(fixturePath, bracketFile);
    openDatabase(paths.dbPath).close();

    const result = ingestOfxPaths({
      paths,
      sourcePath: resolveIngestUserPath(bracketFile),
    });
    assert.equal(result.filesProcessed, 1);
    assert.equal(fs.existsSync(bracketFile), false);
    assert.ok(fs.existsSync(path.join(paths.archive, "Statement [1].ofx")));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(exportDir, { recursive: true, force: true });
  }
});

test("listOfxFiles skips directories whose names look like OFX files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-list-ofx-"));
  try {
    fs.mkdirSync(path.join(dir, "exports.ofx"));
    fs.writeFileSync(path.join(dir, "notes.txt"), "x");
    fs.copyFileSync(fixturePath, path.join(dir, "a.ofx"));
    fs.copyFileSync(fixturePath, path.join(dir, "b.QFX"));
    assert.deepEqual(listOfxFiles(dir), [
      path.join(dir, "a.ofx"),
      path.join(dir, "b.QFX"),
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("listOfxFiles with recursive scans subdirectories", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-list-rec-"));
  try {
    const nested = path.join(dir, "nested");
    fs.mkdirSync(nested);
    fs.mkdirSync(path.join(nested, "exports.ofx"));
    fs.copyFileSync(fixturePath, path.join(dir, "top.ofx"));
    fs.copyFileSync(fixturePath, path.join(nested, "deep.qfx"));
    assert.deepEqual(listOfxFiles(dir), [path.join(dir, "top.ofx")]);
    assert.deepEqual(listOfxFiles(dir, { recursive: true }).sort(), [
      path.join(dir, "top.ofx"),
      path.join(nested, "deep.qfx"),
    ].sort());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ingest from a directory archives into ANTIBUDGET_HOME and clears the source dir", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-ingest-dir-"));
  const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-export-dir-"));
  try {
    const paths = resolvePaths({ home: tmpHome, createDirs: true });
    fs.copyFileSync(fixturePath, path.join(exportDir, "one.ofx"));
    fs.copyFileSync(fixturePath, path.join(exportDir, "two.qfx"));
    openDatabase(paths.dbPath).close();

    const result = ingestOfxPaths({ paths, sourcePath: exportDir });
    assert.equal(result.filesProcessed, 2);
    assert.equal(listOfxFiles(exportDir).length, 0);
    assert.ok(fs.existsSync(path.join(paths.archive, "one.ofx")));
    assert.ok(fs.existsSync(path.join(paths.archive, "two.qfx")));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(exportDir, { recursive: true, force: true });
  }
});

test("ingest from a glob pattern resolves multiple files", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-ingest-glob-home-"));
  const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-ingest-glob-"));
  try {
    const paths = resolvePaths({ home: tmpHome, createDirs: true });
    fs.copyFileSync(fixturePath, path.join(exportDir, "a.ofx"));
    fs.copyFileSync(fixturePath, path.join(exportDir, "b.ofx"));
    fs.writeFileSync(path.join(exportDir, "skip.txt"), "");
    openDatabase(paths.dbPath).close();

    const pattern = resolveIngestUserPath(path.join(exportDir, "*.ofx"));
    const result = ingestOfxPaths({ paths, sourcePath: pattern });
    assert.equal(result.filesProcessed, 2);
    assert.equal(listOfxFiles(exportDir).length, 0);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(exportDir, { recursive: true, force: true });
  }
});

test("ingest rejects missing explicit path", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-ingest-missing-"));
  const paths = resolvePaths({ home: tmpHome, createDirs: true });
  assert.throws(
    () => ingestOfxPaths({ paths, sourcePath: path.join(tmpHome, "no-such.ofx") }),
    /Ingest path not found/,
  );
});

test("ingest is idempotent when the same OFX is processed twice", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-test-"));
  const paths = resolvePaths({ home: tmpHome, createDirs: true });
  const inboxFile = path.join(paths.inbox, "sample.ofx");
  fs.copyFileSync(fixturePath, inboxFile);

  openDatabase(paths.dbPath).close();

  const first = ingestOfxPaths({ paths });
  assert.equal(first.filesProcessed, 1);
  assert.equal(first.transactionsInserted, 5);
  assert.equal(first.transactionsSkipped, 0);
  assert.equal(listOfxFiles(paths.inbox).length, 0);
  assert.ok(fs.existsSync(path.join(paths.archive, "sample.ofx")));

  fs.copyFileSync(fixturePath, inboxFile);
  const db = openDatabase(paths.dbPath);
  assert.equal(countTransactions(db), 5);

  const second = ingestOfxPaths({ paths, db });
  db.close();

  assert.equal(second.filesProcessed, 1);
  assert.equal(second.transactionsInserted, 0);
  assert.equal(second.transactionsSkipped, 5);

  const dbCheck = openDatabase(paths.dbPath);
  assert.equal(countTransactions(dbCheck), 5);
  dbCheck.close();
});

test("parseOfxContent scopes ACCTID to BANKACCTFROM/CCACCTFROM and ignores BANKACCTTO", () => {
  const sgml = `OFXHEADER:100
DATA:OFXSGML
VERSION:102

<OFX>
<BANKMSGSRSV1>
<STMTTRNRS>
<STMTRS>
<BANKACCTFROM>
<BANKID>999
<ACCTID>checking-from-01
<ACCTTYPE>CHECKING
</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN>
<TRNTYPE>XFER
<DTPOSTED>20260115120000
<TRNAMT>-100.00
<FITID>xfer-001
<NAME>TRANSFER OUT
<BANKACCTTO>
<BANKID>888
<ACCTID>savings-dest-99
<ACCTTYPE>SAVINGS
</BANKACCTTO>
</STMTTRN>
</BANKTRANLIST>
<LEDGERBAL>
<BALAMT>500.00
</LEDGERBAL>
</STMTRS>
</STMTTRNRS>
</BANKMSGSRSV1>
</OFX>`;

  const parsedSgml = parseOfxContent(sgml);
  assert.equal(parsedSgml.account.acctId, "checking-from-01");
  assert.equal(parsedSgml.account.ledgerBalanceCents, 50_000);
  assert.equal(parsedSgml.transactions.length, 1);
  assert.equal(parsedSgml.transactions[0].fitid, "xfer-001");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<OFX>
  <CREDITCARDMSGSRSV1>
    <CCSTMTTRNRS>
      <CCSTMTRS>
        <CCACCTFROM><ACCTID>card-from-4242</ACCTID></CCACCTFROM>
        <BANKTRANLIST>
          <STMTTRN>
            <TRNTYPE>XFER</TRNTYPE>
            <DTPOSTED>20260116120000</DTPOSTED>
            <TRNAMT>250.00</TRNAMT>
            <FITID>cc-xfer-001</FITID>
            <NAME>PAYMENT</NAME>
            <BANKACCTTO><ACCTID>checking-dest-01</ACCTID></BANKACCTTO>
          </STMTTRN>
        </BANKTRANLIST>
        <LEDGERBAL><BALAMT>-125.00</BALAMT></LEDGERBAL>
      </CCSTMTRS>
    </CCSTMTTRNRS>
  </CREDITCARDMSGSRSV1>
</OFX>`;

  const parsedXml = parseOfxContent(xml);
  assert.equal(parsedXml.account.acctId, "card-from-4242");
  assert.equal(parsedXml.account.ledgerBalanceCents, -12_500);
  assert.equal(parsedXml.transactions.length, 1);
});

test("parseOfxContent rejects statement genuinely missing ACCTID even with BANKACCTTO", () => {
  assert.throws(
    () =>
      parseOfxContent(`<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>
<BANKACCTFROM><BANKID>999</BANKID></BANKACCTFROM>
<BANKTRANLIST><STMTTRN><DTPOSTED>20260115</DTPOSTED><TRNAMT>-10.00</TRNAMT><FITID>f1</FITID><BANKACCTTO><ACCTID>dest-only</ACCTID></BANKACCTTO></STMTTRN></BANKTRANLIST>
</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`),
    /missing ACCTID/,
  );
  assert.throws(
    () =>
      parseOfxContent(`<OFX><BANKACCTTO><ACCTID>dest-only</ACCTID></BANKACCTTO></OFX>`),
    /missing ACCTID/,
  );
});

test("multi-statement OFX ingests all accounts and transactions idempotently", () => {
  const multiOfx = `OFXHEADER:100
DATA:OFXSGML
VERSION:102

<OFX>
<BANKMSGSRSV1>
<STMTTRNRS>
<TRNUID>1
<STMTRS>
<CURDEF>USD
<BANKACCTFROM>
<BANKID>999
<ACCTID>multi-chk-01
<ACCTTYPE>CHECKING
</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20260105120000
<TRNAMT>-42.17
<FITID>multi-chk-tx-1
<NAME>GROCERY
<BANKACCTTO>
<ACCTID>external-payee-99
</BANKACCTTO>
</STMTTRN>
</BANKTRANLIST>
<LEDGERBAL>
<BALAMT>1000.00
</LEDGERBAL>
</STMTRS>
</STMTTRNRS>
</BANKMSGSRSV1>
<CREDITCARDMSGSRSV1>
<CCSTMTTRNRS>
<TRNUID>2
<CCSTMTRS>
<CURDEF>USD
<CCACCTFROM>
<ACCTID>multi-cc-02
</CCACCTFROM>
<BANKTRANLIST>
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20260108120000
<TRNAMT>-15.50
<FITID>multi-cc-tx-1
<NAME>COFFEE SHOP
</STMTTRN>
<STMTTRN>
<TRNTYPE>CREDIT
<DTPOSTED>20260109120000
<TRNAMT>42.17
<FITID>multi-cc-tx-2
<NAME>PAYMENT
</STMTTRN>
</BANKTRANLIST>
<LEDGERBAL>
<BALAMT>-200.00
</LEDGERBAL>
</CCSTMTRS>
</CCSTMTTRNRS>
</CREDITCARDMSGSRSV1>
</OFX>`;

  const statements = parseOfxStatements(multiOfx);
  assert.equal(statements.length, 2);
  assert.equal(statements[0].account.acctId, "multi-chk-01");
  assert.equal(statements[0].account.ledgerBalanceCents, 100_000);
  assert.equal(statements[0].transactions.length, 1);
  assert.equal(statements[1].account.acctId, "multi-cc-02");
  assert.equal(statements[1].account.ledgerBalanceCents, -20_000);
  assert.equal(statements[1].transactions.length, 2);

  assert.throws(() => parseOfxContent(multiOfx), /multiple statements/);

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-multi-stmt-"));
  try {
    const paths = resolvePaths({ home: tmpHome, createDirs: true });
    openDatabase(paths.dbPath).close();
    const firstPath = path.join(paths.inbox, "multi.ofx");
    fs.writeFileSync(firstPath, multiOfx, "utf8");

    const first = ingestOfxPaths({ paths });
    assert.equal(first.filesProcessed, 1);
    assert.equal(first.transactionsInserted, 3);
    assert.equal(first.transactionsSkipped, 0);

    const secondPath = path.join(paths.inbox, "multi-again.ofx");
    fs.writeFileSync(secondPath, multiOfx, "utf8");
    const second = ingestOfxPaths({ paths });
    assert.equal(second.filesProcessed, 1);
    assert.equal(second.transactionsInserted, 0);
    assert.equal(second.transactionsSkipped, 3);

    const db = openDatabase(paths.dbPath);
    assert.equal(countTransactions(db), 3);
    const accounts = listAccountBalances(db).sort((a, b) => a.acctId.localeCompare(b.acctId));
    assert.equal(accounts.length, 2);
    assert.deepEqual(
      accounts.map((a) => ({ acctId: a.acctId, ledgerBalanceCents: a.ledgerBalanceCents })),
      [
        { acctId: "multi-cc-02", ledgerBalanceCents: -20_000 },
        { acctId: "multi-chk-01", ledgerBalanceCents: 100_000 },
      ],
    );
    db.close();
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("parseOfxStatements rejects unclosed XML statement blocks and keeps SGML trailing transactions without </BANKTRANLIST>", () => {
  assert.throws(
    () =>
      parseOfxStatements(`<?xml version="1.0" encoding="UTF-8"?>
<OFX>
  <BANKMSGSRSV1>
    <STMTTRNRS>
      <STMTRS>
        <BANKACCTFROM><ACCTID>a-1</ACCTID></BANKACCTFROM>
        <BANKTRANLIST>
          <STMTTRN><DTPOSTED>20260105</DTPOSTED><TRNAMT>-10.00</TRNAMT><FITID>f-1</FITID></STMTTRN>
        </BANKTRANLIST>
      </STMTRS>
      <STMTRS>
        <BANKACCTFROM><ACCTID>a-2</ACCTID></BANKACCTFROM>
        <BANKTRANLIST>
          <STMTTRN><DTPOSTED>20260106</DTPOSTED><TRNAMT>-20.00</TRNAMT><FITID>f-2</FITID></STMTTRN>
        </BANKTRANLIST>
    </STMTTRNRS>
  </BANKMSGSRSV1>
</OFX>`),
    /unclosed STMTRS/,
  );

  const sgmlNoCloseTranList = `OFXHEADER:100
DATA:OFXSGML
VERSION:102

<OFX>
<BANKMSGSRSV1>
<STMTTRNRS>
<STMTRS>
<BANKACCTFROM><ACCTID>sgml-open-list</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN><DTPOSTED>20260105<TRNAMT>-10.00<FITID>t-1<NAME>ONE
<STMTTRN><DTPOSTED>20260106<TRNAMT>-20.00<FITID>t-2<NAME>TWO
</STMTRS>
</STMTTRNRS>
</BANKMSGSRSV1>
</OFX>`;

  const parsed = parseOfxStatements(sgmlNoCloseTranList);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].account.acctId, "sgml-open-list");
  assert.equal(parsed[0].transactions.length, 2);
  assert.equal(parsed[0].transactions[1].fitid, "t-2");
});
