import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolvePaths } from "../src/config.js";
import { countTransactions, listAccountBalanceHistory, listAccountBalances, openDatabase } from "../src/db.js";
import { ingestOfxPaths, listOfxFiles, expandTilde, resolveIngestUserPath, pathContainsGlob } from "../src/ingest.js";
import {
  decodeOfxBuffer,
  ofxAmountToCents,
  ofxDateToIso,
  parseOfxContent,
  parseOfxFile,
  parseOfxFileStatements,
  parseOfxStatements,
} from "../src/ofx.js";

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

test("ofxDateToIso handles bracketed timezone offsets, fractional seconds, and calendar validation", () => {
  assert.equal(ofxDateToIso("20260105[-5:EST]"), "2026-01-05T05:00:00Z");
  assert.equal(ofxDateToIso("20260105000000[-5:EST]"), "2026-01-05T05:00:00Z");
  assert.equal(ofxDateToIso("20260105120000[-5:EST]"), "2026-01-05T17:00:00Z");
  assert.equal(ofxDateToIso("20260105120000.500[-5:EST]"), "2026-01-05T17:00:00Z");
  assert.equal(ofxDateToIso("20260105230000[-5:EST]"), "2026-01-06T04:00:00Z");
  assert.equal(ofxDateToIso("20260105010000[+5.5:IST]"), "2026-01-04T19:30:00Z");
  assert.equal(ofxDateToIso("20260105010000[+05:30:IST]"), "2026-01-04T19:30:00Z");
  assert.equal(ofxDateToIso("20260105003000[-00:30:X]"), "2026-01-05T01:00:00Z");
  assert.equal(ofxDateToIso("20260105120000[0:GMT]"), "2026-01-05T12:00:00Z");
  assert.equal(ofxDateToIso("20260105"), "2026-01-05T00:00:00Z");

  for (const invalid of [
    "20260105[bad]",
    "20260230",
    "20260105120000[+15:XX]",
    "20260105120000[-05:60:XX]",
    "2026010",
  ]) {
    assert.throws(() => ofxDateToIso(invalid), /Invalid DTPOSTED/);
  }
});

test("parseOfxFile, parseOfxFileStatements, and ingestOfxPaths decode CHARSET:1252 and UTF-8 cleanly", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-win1252-home-"));
  const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-win1252-src-"));
  try {
    const preOfx = Buffer.from(
      [
        "OFXHEADER:100",
        "DATA:OFXSGML",
        "VERSION:102",
        "SECURITY:NONE",
        "ENCODING:USASCII",
        "CHARSET:1252",
        "COMPRESSION:NONE",
        "OLDFILEUID:NONE",
        "NEWFILEUID:NONE",
        "",
        "<OFX>",
        "<BANKMSGSRSV1><STMTTRNRS><STMTRS>",
        "<BANKACCTFROM><ACCTID>msmoney-1252</BANKACCTFROM>",
        "<BANKTRANLIST>",
        "<STMTTRN><DTPOSTED>20260105[-5:EST]<TRNAMT>-14.25<FITID>cp1252-1<NAME>",
      ].join("\n"),
      "ascii",
    );
    // Windows-1252 bytes: 0xC9 (É), "picerie ", 0x80 (€), " ", 0x92 (’), 0xE9 (é)
    const cp1252Name = Buffer.concat([
      Buffer.from([0xc9]),
      Buffer.from("picerie ", "ascii"),
      Buffer.from([0x80, 0x20, 0x92, 0xe9]),
    ]);
    const midOfx = Buffer.from(
      "\n<MEMO>Caf",
      "ascii",
    );
    const cp1252MemoTail = Buffer.from([0xe9]);
    const postOfx = Buffer.from(
      [
        "",
        "<STMTTRN><DTPOSTED>20260105120000[-5:EST]<TRNAMT>-9.00<FITID>cp1252-2<NAME>Bistro",
        "</BANKTRANLIST>",
        "</STMTRS></STMTTRNRS></BANKMSGSRSV1>",
        "</OFX>",
      ].join("\n"),
      "ascii",
    );

    const fileBytes = Buffer.concat([preOfx, cp1252Name, midOfx, cp1252MemoTail, postOfx]);
    const filePath = path.join(exportDir, "msmoney-1252.ofx");
    fs.writeFileSync(filePath, fileBytes);

    const parsed = parseOfxFile(filePath);
    assert.equal(parsed.account.acctId, "msmoney-1252");
    assert.equal(parsed.transactions.length, 2);
    assert.equal(parsed.transactions[0].postedAt, "2026-01-05T05:00:00Z");
    assert.equal(parsed.transactions[0].payee, "Épicerie € ’é");
    assert.equal(parsed.transactions[0].memo, "Café");
    assert.ok(!parsed.transactions[0].payee?.includes("\uFFFD"));
    assert.ok(!parsed.transactions[0].memo?.includes("\uFFFD"));
    assert.equal(parsed.transactions[1].postedAt, "2026-01-05T17:00:00Z");

    const parsedMulti = parseOfxFileStatements(filePath);
    assert.equal(parsedMulti.length, 1);
    assert.equal(parsedMulti[0].transactions[0].payee, "Épicerie € ’é");

    const paths = resolvePaths({ home: tmpHome, createDirs: true });
    openDatabase(paths.dbPath).close();
    const ingestResult = ingestOfxPaths({ paths, sourcePath: filePath });
    assert.equal(ingestResult.filesProcessed, 1);
    assert.equal(ingestResult.transactionsInserted, 2);

    // UTF-8 headers and XML UTF-8 continue to decode multibyte UTF-8 accurately.
    const utf8Ofx = Buffer.from(
      "OFXHEADER:100\nENCODING:UTF-8\nCHARSET:NONE\n\n<OFX><NAME>Café ☕</OFX>",
      "utf8",
    );
    assert.ok(decodeOfxBuffer(utf8Ofx).includes("Café ☕"));

    const xmlUtf8 = Buffer.from(
      '<?xml version="1.0" encoding="UTF-8"?><OFX><NAME>Crème brûlée</NAME></OFX>',
      "utf8",
    );
    assert.ok(decodeOfxBuffer(xmlUtf8).includes("Crème brûlée"));

    // ENCODING:1252 without CHARSET still decodes as Windows-1252.
    const encodingOnly1252 = Buffer.concat([
      Buffer.from("OFXHEADER:100\nENCODING:1252\n\n<OFX><NAME>Caf", "ascii"),
      Buffer.from([0xe9]),
      Buffer.from("</OFX>", "ascii"),
    ]);
    assert.ok(decodeOfxBuffer(encodingOnly1252).includes("Café"));

    // Body text must not spoof header encoding detection.
    const bodySpoofUtf8 = Buffer.from(
      'OFXHEADER:100\nENCODING:UTF-8\n\n<OFX><MEMO>CHARSET:1252 <?xml encoding="WINDOWS-1252"?> — Café</MEMO></OFX>',
      "utf8",
    );
    assert.ok(decodeOfxBuffer(bodySpoofUtf8).includes("— Café"));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(exportDir, { recursive: true, force: true });
  }
});

test("parseOfxContent extracts LEDGERBAL DTASOF without bleeding from AVAILBAL", () => {
  const sgmlWithAvail = [
    "OFXHEADER:100",
    "<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>",
    "<BANKACCTFROM><ACCTID>chk-dtasof</ACCTID></BANKACCTFROM>",
    "<BANKTRANLIST></BANKTRANLIST>",
    "<LEDGERBAL><BALAMT>450.25</BALAMT><DTASOF>20260215120000[-5:EST]</LEDGERBAL>",
    "<AVAILBAL><BALAMT>400.00<DTASOF>20260216120000</AVAILBAL>",
    "</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>",
  ].join("\n");
  const parsedWithDt = parseOfxContent(sgmlWithAvail);
  assert.equal(parsedWithDt.account.ledgerBalanceCents, 45_025);
  assert.equal(parsedWithDt.account.ledgerBalanceAsOf, "2026-02-15T17:00:00.000Z");

  const sgmlFracEarly = [
    "OFXHEADER:100",
    "<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>",
    "<BANKACCTFROM><ACCTID>frac-chk</ACCTID></BANKACCTFROM>",
    "<BANKTRANLIST></BANKTRANLIST>",
    "<LEDGERBAL><BALAMT>111.00<DTASOF>20260215120000.100</LEDGERBAL>",
    "</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>",
  ].join("\n");
  const sgmlFracLate = sgmlFracEarly.replace("111.00", "222.00").replace(".100", ".900");
  assert.equal(parseOfxContent(sgmlFracEarly).account.ledgerBalanceAsOf, "2026-02-15T12:00:00.100Z");
  assert.equal(parseOfxContent(sgmlFracLate).account.ledgerBalanceAsOf, "2026-02-15T12:00:00.900Z");

  const sgmlNoLedgerDt = [
    "OFXHEADER:100",
    "<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>",
    "<BANKACCTFROM><ACCTID>chk-nodtasof</ACCTID></BANKACCTFROM>",
    "<BANKTRANLIST></BANKTRANLIST>",
    "<LEDGERBAL><BALAMT>100.00",
    "<AVAILBAL><BALAMT>90.00<DTASOF>20260220",
    "</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>",
  ].join("\n");
  const parsedNoDt = parseOfxContent(sgmlNoLedgerDt);
  assert.equal(parsedNoDt.account.ledgerBalanceCents, 10_000);
  assert.equal(parsedNoDt.account.ledgerBalanceAsOf, null);

  const xmlWithDt = `<?xml version="1.0" encoding="UTF-8"?><OFX><CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><CCACCTFROM><ACCTID>cc-dt</ACCTID></CCACCTFROM><BANKTRANLIST></BANKTRANLIST><LEDGERBAL><BALAMT>-75.10</BALAMT><DTASOF>20260301</DTASOF></LEDGERBAL></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>`;
  const parsedXml = parseOfxContent(xmlWithDt);
  assert.equal(parsedXml.account.ledgerBalanceCents, -7_510);
  assert.equal(parsedXml.account.ledgerBalanceAsOf, "2026-03-01T00:00:00.000Z");

  const xmlEmptyDt = `<?xml version="1.0" encoding="UTF-8"?><OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKACCTFROM><ACCTID>chk-empty-dt</ACCTID></BANKACCTFROM><BANKTRANLIST></BANKTRANLIST><LEDGERBAL><BALAMT>50.00</BALAMT><DTASOF></DTASOF></LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
  const parsedEmptyDt = parseOfxContent(xmlEmptyDt);
  assert.equal(parsedEmptyDt.account.ledgerBalanceCents, 5_000);
  assert.equal(parsedEmptyDt.account.ledgerBalanceAsOf, null);
});

test("out-of-order OFX ingestion keeps chronologically latest ledger balance", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-outoforder-"));
  try {
    const paths = resolvePaths({ home: tmpHome, createDirs: true });
    openDatabase(paths.dbPath).close();

    // Alphabetically feb.ofx runs before jan.ofx in the inbox
    fs.writeFileSync(
      path.join(paths.inbox, "feb.ofx"),
      [
        "OFXHEADER:100",
        "<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>",
        "<BANKACCTFROM><ACCTID>oo-chk</ACCTID></BANKACCTFROM>",
        "<BANKTRANLIST></BANKTRANLIST>",
        "<LEDGERBAL><BALAMT>800.00<DTASOF>20260228</LEDGERBAL>",
        "</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(paths.inbox, "jan.ofx"),
      [
        "OFXHEADER:100",
        "<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>",
        "<BANKACCTFROM><ACCTID>oo-chk</ACCTID></BANKACCTFROM>",
        "<BANKTRANLIST></BANKTRANLIST>",
        "<LEDGERBAL><BALAMT>1000.00<DTASOF>20260131</LEDGERBAL>",
        "</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>",
      ].join("\n"),
    );
    ingestOfxPaths({ paths });

    const db = openDatabase(paths.dbPath);
    try {
      const balances = listAccountBalances(db);
      assert.equal(balances.length, 1);
      assert.equal(balances[0].ledgerBalanceCents, 80_000);
      assert.equal(balances[0].balanceAsOf, "2026-02-28T00:00:00.000Z");

      // Statement missing both DTASOF and transactions must not synthesize a wall-clock snapshot
      fs.writeFileSync(
        path.join(paths.inbox, "nodates.ofx"),
        [
          "OFXHEADER:100",
          "<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>",
          "<BANKACCTFROM><ACCTID>nodate-chk</ACCTID></BANKACCTFROM>",
          "<BANKTRANLIST></BANKTRANLIST>",
          "<LEDGERBAL><BALAMT>500.00</LEDGERBAL>",
          "</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>",
        ].join("\n"),
      );
      ingestOfxPaths({ paths, db });
      const histForNoDate = listAccountBalanceHistory(db).filter((h) => h.acctId === "nodate-chk");
      assert.equal(histForNoDate.length, 0);
      const noDateAcct = listAccountBalances(db).find((a) => a.acctId === "nodate-chk");
      assert.equal(noDateAcct?.ledgerBalanceCents, 50_000);
      assert.equal(noDateAcct?.balanceAsOf, null);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
