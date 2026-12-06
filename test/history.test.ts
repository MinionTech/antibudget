import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createApiContext,
  handleGetHistoryStatus,
  handleRedo,
  handleSetTransactionCategory,
  handleUndo,
} from "../src/api.js";
import { categorizeTransactions } from "../src/categorize.js";
import { resolvePaths } from "../src/config.js";
import {
  countTransactions,
  insertTransactionFromHistory,
  listAccountBalanceHistory,
  listAllTransactions,
  openDatabase,
} from "../src/db.js";
import {
  getHistoryStatus,
  redoLedgerMutation,
  undoLedgerMutation,
} from "../src/history.js";
import { ingestOfxPaths } from "../src/ingest.js";
import {
  setManualTransactionCategoryInDb,
  setManualTransactionTransferInDb,
} from "../src/manual.js";

const repoRoot = path.join(import.meta.dirname, "..", "..");
const fixturePath = path.join(repoRoot, "fixtures", "sample.ofx");
const rulesExamplePath = path.join(repoRoot, "fixtures", "rules.example.yaml");

function setupHomeWithIngest(): ReturnType<typeof resolvePaths> {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-history-"));
  const paths = resolvePaths({ home: tmpHome, createDirs: true });
  fs.copyFileSync(fixturePath, path.join(paths.inbox, "sample.ofx"));
  openDatabase(paths.dbPath).close();
  ingestOfxPaths({ paths, recordHistory: true });
  return paths;
}

test("undo and redo manual category change", () => {
  const paths = setupHomeWithIngest();
  const db = openDatabase(paths.dbPath);
  const tx = listAllTransactions(db).find((t) => t.categoryId === null);
  assert.ok(tx);
  db.close();

  const ctx = createApiContext({ home: paths.home });
  handleSetTransactionCategory(ctx, {
    acctId: tx!.acctId,
    fitid: tx!.fitid,
    categoryName: "Test Category",
  });

  let status = handleGetHistoryStatus(ctx) as { canUndo: boolean; canRedo: boolean };
  assert.equal(status.canUndo, true);
  assert.equal(status.canRedo, false);

  const undo = handleUndo(ctx) as { applied: boolean; kind: string };
  assert.equal(undo.applied, true);
  assert.equal(undo.kind, "category");

  const dbAfterUndo = openDatabase(paths.dbPath);
  const row = listAllTransactions(dbAfterUndo).find((t) => t.fitid === tx!.fitid);
  assert.equal(row?.categoryName, null);
  assert.equal(row?.isManualOverride, false);
  dbAfterUndo.close();

  status = handleGetHistoryStatus(ctx) as { canUndo: boolean; canRedo: boolean };
  assert.equal(status.canRedo, true);

  const redo = handleRedo(ctx) as { applied: boolean };
  assert.equal(redo.applied, true);

  const dbAfterRedo = openDatabase(paths.dbPath);
  const row2 = listAllTransactions(dbAfterRedo).find((t) => t.fitid === tx!.fitid);
  assert.equal(row2?.categoryName, "Test Category");
  assert.equal(row2?.isManualOverride, true);
  dbAfterRedo.close();
});

test("undo ingest removes inserted transactions", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-history-ingest-"));
  const paths = resolvePaths({ home: tmpHome, createDirs: true });
  fs.copyFileSync(fixturePath, path.join(paths.inbox, "sample.ofx"));
  openDatabase(paths.dbPath).close();
  ingestOfxPaths({ paths, recordHistory: true });
  assert.ok(countTransactions(openDatabase(paths.dbPath)) > 0);
  openDatabase(paths.dbPath).close();

  const db = openDatabase(paths.dbPath);
  const result = undoLedgerMutation(db);
  assert.equal(result.applied, true);
  assert.equal(result.kind, "ingest");
  assert.equal(countTransactions(db), 0);
  db.close();

  const db2 = openDatabase(paths.dbPath);
  const redo = redoLedgerMutation(db2);
  assert.equal(redo.applied, true);
  assert.ok(countTransactions(db2) > 0);
  db2.close();
});

test("insertTransactionFromHistory accepts legacy rows without classification", () => {
  const paths = setupHomeWithIngest();
  const db = openDatabase(paths.dbPath);
  const account = db
    .prepare("SELECT id FROM accounts WHERE acct_id = ?")
    .get("checking-synth-001") as unknown as { id: number };
  const inserted = insertTransactionFromHistory(db, {
    accountId: account.id,
    fitid: "legacy-redo-fitid",
    amountCents: -100,
    postedAt: "2026-01-15T12:00:00.000Z",
    payee: "Legacy",
    memo: null,
  } as Parameters<typeof insertTransactionFromHistory>[1]);
  assert.equal(inserted, true);
  db.close();
});

test("undo ingest restores account ledger balance snapshot", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-history-bal-"));
  const paths = resolvePaths({ home: tmpHome, createDirs: true });
  fs.copyFileSync(fixturePath, path.join(paths.inbox, "sample.ofx"));
  openDatabase(paths.dbPath).close();
  ingestOfxPaths({ paths, recordHistory: true });
  const db = openDatabase(paths.dbPath);
  const beforeUndo = db
    .prepare("SELECT ledger_balance_cents FROM accounts WHERE acct_id = ?")
    .get("checking-synth-001") as unknown as { ledger_balance_cents: number };
  undoLedgerMutation(db);
  const afterUndo = db
    .prepare("SELECT ledger_balance_cents FROM accounts WHERE acct_id = ?")
    .get("checking-synth-001") as unknown as { ledger_balance_cents: number | null };
  assert.equal(afterUndo.ledger_balance_cents, null);
  redoLedgerMutation(db);
  const afterRedo = db
    .prepare("SELECT ledger_balance_cents FROM accounts WHERE acct_id = ?")
    .get("checking-synth-001") as unknown as { ledger_balance_cents: number };
  assert.equal(afterRedo.ledger_balance_cents, beforeUndo.ledger_balance_cents);
  db.close();
});

test("new mutation after undo-all clears abandoned history branch", () => {
  const paths = setupHomeWithIngest();
  const db = openDatabase(paths.dbPath);
  const txs = listAllTransactions(db).filter((t) => t.categoryId === null);
  assert.ok(txs.length >= 2);
  setManualTransactionCategoryInDb(db, {
    acctId: txs[0].acctId,
    fitid: txs[0].fitid,
    categoryName: "A",
  });
  setManualTransactionCategoryInDb(db, {
    acctId: txs[1].acctId,
    fitid: txs[1].fitid,
    categoryName: "B",
  });
  undoLedgerMutation(db);
  undoLedgerMutation(db);
  assert.equal(getHistoryStatus(db).canRedo, true);
  setManualTransactionCategoryInDb(db, {
    acctId: txs[0].acctId,
    fitid: txs[0].fitid,
    categoryName: "C",
  });
  assert.equal(getHistoryStatus(db).canRedo, false);
  const undo = undoLedgerMutation(db);
  assert.equal(undo.applied, true);
  assert.equal(undo.kind, "category");
  const rowB = listAllTransactions(db).find((t) => t.fitid === txs[1].fitid);
  assert.equal(rowB?.categoryName, null);
  db.close();
});

test("new mutation clears redo branch", () => {
  const paths = setupHomeWithIngest();
  const db = openDatabase(paths.dbPath);
  const txs = listAllTransactions(db).filter((t) => t.categoryId === null);
  assert.ok(txs.length >= 2);
  setManualTransactionCategoryInDb(db, {
    acctId: txs[0].acctId,
    fitid: txs[0].fitid,
    categoryName: "A",
  });
  setManualTransactionCategoryInDb(db, {
    acctId: txs[1].acctId,
    fitid: txs[1].fitid,
    categoryName: "B",
  });
  undoLedgerMutation(db);
  assert.equal(getHistoryStatus(db).canRedo, true);
  setManualTransactionCategoryInDb(db, {
    acctId: txs[0].acctId,
    fitid: txs[0].fitid,
    categoryName: "C",
  });
  assert.equal(getHistoryStatus(db).canRedo, false);
  db.close();
});

test("undo ingest restores rule categorization on pre-existing transactions", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-history-rules-"));
  const paths = resolvePaths({ home: tmpHome, createDirs: true });
  fs.copyFileSync(fixturePath, path.join(paths.inbox, "sample.ofx"));
  openDatabase(paths.dbPath).close();
  ingestOfxPaths({ paths, recordHistory: false });
  fs.copyFileSync(rulesExamplePath, paths.rulesPath);
  const reimportPath = path.join(paths.inbox, "reimport.ofx");
  fs.copyFileSync(fixturePath, reimportPath);
  ingestOfxPaths({ paths, sourcePath: reimportPath, recordHistory: true });
  const db = openDatabase(paths.dbPath);
  const amazon = listAllTransactions(db).find((t) => /amazon/i.test(t.payee ?? ""));
  assert.ok(amazon?.categoryName);
  undoLedgerMutation(db);
  const afterUndo = listAllTransactions(db).find((t) => t.fitid === amazon!.fitid);
  assert.equal(afterUndo?.categoryName, null);
  const redo = redoLedgerMutation(db);
  assert.equal(redo.applied, true);
  const afterRedo = listAllTransactions(db).find((t) => t.fitid === amazon!.fitid);
  assert.equal(afterRedo?.categoryName, "Shopping");
  db.close();
});

test("undo and redo ingest restore multi-snapshot account_balance_snapshots history", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-history-snap-"));
  try {
    const paths = resolvePaths({ home: tmpHome, createDirs: true });
    openDatabase(paths.dbPath).close();

    const janPath = path.join(paths.inbox, "jan.ofx");
    fs.writeFileSync(
      janPath,
      [
        "OFXHEADER:100",
        "<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>",
        "<BANKACCTFROM><ACCTID>snap-chk</ACCTID></BANKACCTFROM>",
        "<BANKTRANLIST>",
        "<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260110<TRNAMT>1000.00<FITID>jan-1<NAME>PAY</STMTTRN>",
        "</BANKTRANLIST>",
        "<LEDGERBAL><BALAMT>1000.00<DTASOF>20260131</LEDGERBAL>",
        "</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>",
      ].join("\n"),
    );
    ingestOfxPaths({ paths, recordHistory: true });

    const febPath = path.join(paths.inbox, "feb.ofx");
    fs.writeFileSync(
      febPath,
      [
        "OFXHEADER:100",
        "<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>",
        "<BANKACCTFROM><ACCTID>snap-chk</ACCTID></BANKACCTFROM>",
        "<BANKTRANLIST>",
        "<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260210<TRNAMT>-200.00<FITID>feb-1<NAME>RENT</STMTTRN>",
        "</BANKTRANLIST>",
        "<LEDGERBAL><BALAMT>800.00<DTASOF>20260228</LEDGERBAL>",
        "</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>",
      ].join("\n"),
    );
    ingestOfxPaths({ paths, recordHistory: true });

    const db = openDatabase(paths.dbPath);
    try {
      assert.deepEqual(listAccountBalanceHistory(db), [
        { acctId: "snap-chk", balanceCents: 100_000, asOf: "2026-01-31T00:00:00.000Z" },
        { acctId: "snap-chk", balanceCents: 80_000, asOf: "2026-02-28T00:00:00.000Z" },
      ]);

      // Unrecorded ingest must be preserved when undoing earlier recorded ingests
      const marPath = path.join(paths.inbox, "mar.ofx");
      fs.writeFileSync(
        marPath,
        [
          "OFXHEADER:100",
          "<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>",
          "<BANKACCTFROM><ACCTID>snap-chk</ACCTID></BANKACCTFROM>",
          "<BANKTRANLIST></BANKTRANLIST>",
          "<LEDGERBAL><BALAMT>950.00<DTASOF>20260331</LEDGERBAL>",
          "</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>",
        ].join("\n"),
      );
      ingestOfxPaths({ paths, db, recordHistory: false });

      undoLedgerMutation(db);
      assert.deepEqual(listAccountBalanceHistory(db), [
        { acctId: "snap-chk", balanceCents: 100_000, asOf: "2026-01-31T00:00:00.000Z" },
        { acctId: "snap-chk", balanceCents: 95_000, asOf: "2026-03-31T00:00:00.000Z" },
      ]);

      undoLedgerMutation(db);
      assert.deepEqual(listAccountBalanceHistory(db), [
        { acctId: "snap-chk", balanceCents: 95_000, asOf: "2026-03-31T00:00:00.000Z" },
      ]);

      redoLedgerMutation(db);
      redoLedgerMutation(db);
      assert.deepEqual(listAccountBalanceHistory(db), [
        { acctId: "snap-chk", balanceCents: 100_000, asOf: "2026-01-31T00:00:00.000Z" },
        { acctId: "snap-chk", balanceCents: 80_000, asOf: "2026-02-28T00:00:00.000Z" },
        { acctId: "snap-chk", balanceCents: 95_000, asOf: "2026-03-31T00:00:00.000Z" },
      ]);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("undo and redo restore manual transfer toggle and category update", () => {
  const paths = setupHomeWithIngest();
  const db = openDatabase(paths.dbPath);
  try {
    const txs = listAllTransactions(db);
    assert.ok(txs.length >= 1);
    const tx = txs[0];
    assert.equal(tx.isTransfer, false);

    setManualTransactionCategoryInDb(db, {
      acctId: tx.acctId,
      fitid: tx.fitid,
      categoryName: "Dining",
    });
    setManualTransactionTransferInDb(db, {
      acctId: tx.acctId,
      fitid: tx.fitid,
      isTransfer: true,
    });

    const afterTransfer = listAllTransactions(db).find((r) => r.fitid === tx.fitid);
    assert.equal(afterTransfer?.isTransfer, true);
    assert.equal(afterTransfer?.categoryName, "Dining");
    assert.equal(getHistoryStatus(db).undoLabel, `Transfer toggle (${tx.fitid})`);

    const undoTransfer = undoLedgerMutation(db);
    assert.equal(undoTransfer.applied, true);
    const afterUndoTransfer = listAllTransactions(db).find((r) => r.fitid === tx.fitid);
    assert.equal(afterUndoTransfer?.isTransfer, false);
    assert.equal(afterUndoTransfer?.categoryName, "Dining");

    const undoCategory = undoLedgerMutation(db);
    assert.equal(undoCategory.applied, true);
    const afterUndoCategory = listAllTransactions(db).find((r) => r.fitid === tx.fitid);
    assert.equal(afterUndoCategory?.categoryName, null);
    assert.equal(afterUndoCategory?.isManualOverride, false);

    redoLedgerMutation(db);
    redoLedgerMutation(db);
    const afterRedo = listAllTransactions(db).find((r) => r.fitid === tx.fitid);
    assert.equal(afterRedo?.categoryName, "Dining");
    assert.equal(afterRedo?.isTransfer, true);
    assert.equal(afterRedo?.isManualOverride, true);

    // Manual transfer toggle must not freeze category rules while protecting isTransfer
    const secondTx = txs.find((r) => r.fitid !== tx.fitid && /amazon/i.test(r.payee ?? ""));
    assert.ok(secondTx);
    assert.equal(secondTx.isManualOverride, false);
    assert.equal(secondTx.isTransfer, false);

    setManualTransactionTransferInDb(db, {
      acctId: secondTx.acctId,
      fitid: secondTx.fitid,
      isTransfer: true,
    });
    fs.copyFileSync(rulesExamplePath, paths.rulesPath);
    categorizeTransactions({ paths, db });
    const afterTransferThenRule = listAllTransactions(db).find((r) => r.fitid === secondTx.fitid);
    assert.equal(afterTransferThenRule?.categoryName, "Shopping");
    assert.equal(afterTransferThenRule?.isManualOverride, false);
    assert.equal(afterTransferThenRule?.isTransfer, true);
    assert.equal(afterTransferThenRule?.isTransferManual, true);

    undoLedgerMutation(db);
    const afterUndoSecondTransfer = listAllTransactions(db).find(
      (r) => r.fitid === secondTx.fitid,
    );
    assert.equal(afterUndoSecondTransfer?.isTransfer, false);
    assert.equal(afterUndoSecondTransfer?.isTransferManual, false);
  } finally {
    db.close();
    fs.rmSync(paths.home, { recursive: true, force: true });
  }
});
