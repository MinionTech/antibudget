import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ApiError,
  createApiContext,
  handleGetCashflowReport,
  handleGetUncategorized,
  handleSetTransactionCategory,
  handleUndo,
} from "../src/api.js";
import { categorizeTransactions } from "../src/categorize.js";
import { resolvePaths } from "../src/config.js";
import {
  getOrCreateCategory,
  insertTransactionIgnore,
  listAllTransactions,
  listCategories,
  openDatabase,
  upsertAccount,
  upsertAccountBalanceSnapshot,
} from "../src/db.js";
import { ingestOfxPaths } from "../src/ingest.js";
import {
  categoryBreakdown,
  incomeExpenseCategoryMatrix,
  InvalidDateRangeError,
  listCategoryTransactions,
} from "../src/reports.js";
import { startAntibudgetServer } from "../src/server.js";

const repoRoot = path.join(import.meta.dirname, "..", "..");
const fixturePath = path.join(repoRoot, "fixtures", "sample.ofx");
const rulesExamplePath = path.join(repoRoot, "fixtures", "rules.example.yaml");

function setupHomeWithoutRules(): ReturnType<typeof resolvePaths> {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-m3-"));
  const paths = resolvePaths({ home: tmpHome, createDirs: true });
  fs.copyFileSync(fixturePath, path.join(paths.inbox, "sample.ofx"));
  openDatabase(paths.dbPath).close();
  ingestOfxPaths({ paths });
  return paths;
}

test("startAntibudgetServer initializes missing database and starts with empty ledger", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-m3-fresh-"));
  const paths = resolvePaths({ home: tmpHome, createDirs: true });
  assert.equal(fs.existsSync(paths.dbPath), false);
  const started = await startAntibudgetServer({ home: paths.home, port: 0 });
  try {
    assert.equal(fs.existsSync(paths.dbPath), true);
    assert.equal(fs.existsSync(paths.inbox), true);
    const res = await fetch(`${started.url}/api/ledger/meta`);
    assert.equal(res.status, 200);
    const meta = (await res.json()) as { transactionCount: number };
    assert.equal(meta.transactionCount, 0);
    const uncategorizedRes = await fetch(`${started.url}/api/transactions/uncategorized`);
    assert.equal(uncategorizedRes.status, 200);
    const data = (await uncategorizedRes.json()) as { transactions: unknown[] };
    assert.deepEqual(data.transactions, []);
  } finally {
    await new Promise<void>((resolve, reject) => {
      started.server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

test("startAntibudgetServer starts when database exists but has no transactions", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-m3-empty-"));
  const paths = resolvePaths({ home: tmpHome, createDirs: true });
  openDatabase(paths.dbPath).close();
  const started = await startAntibudgetServer({ home: paths.home, port: 0 });
  try {
    const res = await fetch(`${started.url}/triage`);
    assert.equal(res.status, 200);
  } finally {
    await new Promise<void>((resolve, reject) => {
      started.server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

test("startAntibudgetServer binds localhost and serves triage page", async () => {
  const paths = setupHomeWithoutRules();
  const started = await startAntibudgetServer({ home: paths.home, port: 0 });
  try {
    assert.equal(started.host, "127.0.0.1");
    const res = await fetch(`${started.url}/triage`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Quick Triage/);
  } finally {
    await new Promise<void>((resolve, reject) => {
      started.server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

test("API set category sets is_manual_override", () => {
  const paths = setupHomeWithoutRules();
  const ctx = createApiContext({ home: paths.home });
  const uncategorized = handleGetUncategorized(ctx, new URLSearchParams()) as {
    transactions: { acctId: string; fitid: string }[];
  };
  assert.ok(uncategorized.transactions.length >= 1);
  const tx = uncategorized.transactions[0];
  handleSetTransactionCategory(ctx, {
    acctId: tx.acctId,
    fitid: tx.fitid,
    categoryName: "Web Triage",
  });
  const db = openDatabase(paths.dbPath);
  const row = listAllTransactions(db).find((t) => t.fitid === tx.fitid);
  assert.equal(row?.categoryName, "Web Triage");
  assert.equal(row?.isManualOverride, true);
  db.close();
});

test("API cashflow report returns monthly series", () => {
  const paths = setupHomeWithoutRules();
  const ctx = createApiContext({ home: paths.home });
  const report = handleGetCashflowReport(ctx) as {
    rows: { month: string; incomeCents: number }[];
  };
  assert.ok(report.rows.length >= 1);
  assert.ok(report.rows.some((r) => r.incomeCents > 0));
});

test("uncategorized payee filter matches AMAZON", () => {
  const paths = setupHomeWithoutRules();
  const ctx = createApiContext({ home: paths.home });
  const filtered = handleGetUncategorized(ctx, new URLSearchParams({ payee: "amazon" })) as {
    transactions: { payee: string | null }[];
  };
  assert.equal(filtered.transactions.length, 1);
  assert.match(filtered.transactions[0].payee ?? "", /AMAZON/i);
});

test("history API undo after categorize", () => {
  const paths = setupHomeWithoutRules();
  const ctx = createApiContext({ home: paths.home });
  const uncategorized = handleGetUncategorized(ctx, new URLSearchParams()) as {
    transactions: { acctId: string; fitid: string }[];
  };
  const tx = uncategorized.transactions[0];
  handleSetTransactionCategory(ctx, {
    acctId: tx.acctId,
    fitid: tx.fitid,
    categoryName: "Undo Me",
  });
  const undo = handleUndo(ctx) as { applied: boolean; kind: string };
  assert.equal(undo.applied, true);
  assert.equal(undo.kind, "category");
  const db = openDatabase(paths.dbPath);
  const row = listAllTransactions(db).find((t) => t.fitid === tx.fitid);
  assert.equal(row?.categoryName, null);
  db.close();
});

test("set category on missing transaction does not create category", () => {
  const paths = setupHomeWithoutRules();
  const ctx = createApiContext({ home: paths.home });
  try {
    handleSetTransactionCategory(ctx, {
      acctId: "checking-synth-001",
      fitid: "no-such-fitid",
      categoryName: "Orphan",
    });
    assert.fail("expected ApiError");
  } catch (err) {
    assert.ok(err instanceof ApiError);
    assert.equal(err.status, 404);
  }
  const db = openDatabase(paths.dbPath);
  assert.equal(listCategories(db).some((c) => c.name === "Orphan"), false);
  db.close();
});

test("GET /api/reports/monthly excludes transactions marked is_transfer = 1", async () => {
  const paths = setupHomeWithoutRules();
  fs.copyFileSync(rulesExamplePath, paths.rulesPath);
  categorizeTransactions({ paths });

  const db = openDatabase(paths.dbPath);
  const transferTx = listAllTransactions(db).find((t) => t.fitid === "20260122-card-payment-001");
  assert.equal(transferTx?.isTransfer, true);
  assert.equal(transferTx?.categoryName, "Transfers");
  db.close();

  const started = await startAntibudgetServer({ home: paths.home, port: 0 });
  try {
    for (const url of [
      `${started.url}/api/reports/monthly`,
      `${started.url}/api/reports/monthly?month=2026-01`,
    ]) {
      const res = await fetch(url);
      assert.equal(res.status, 200);
      const data = (await res.json()) as {
        rows: { categoryName: string | null; totalCents: number }[];
      };
      assert.ok(data.rows.some((r) => r.categoryName === "Shopping" && r.totalCents === -8999));
      assert.equal(
        data.rows.some((r) => r.categoryName === "Transfers"),
        false,
      );
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      started.server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

function setupMultiMonthBreakdownHome(): ReturnType<typeof resolvePaths> {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-breakdown-"));
  const paths = resolvePaths({ home: tmpHome, createDirs: true });
  const db = openDatabase(paths.dbPath);
  try {
    const acct = upsertAccount(db, "acct-main", 500_000);
    const groceriesId = getOrCreateCategory(db, "Groceries");
    const diningId = getOrCreateCategory(db, "Dining");
    const salaryId = getOrCreateCategory(db, "Salary");
    const transfersId = getOrCreateCategory(db, "Transfers");

    const fixtures: {
      fitid: string;
      postedAt: string;
      amountCents: number;
      payee: string;
      memo: string;
      categoryId: number | null;
      isTransfer?: boolean;
    }[] = [
      {
        fitid: "tx-dec-groceries",
        postedAt: "2025-12-15T12:00:00Z",
        amountCents: -10_000,
        payee: "DEC GROCERY",
        memo: "Holiday food",
        categoryId: groceriesId,
      },
      {
        fitid: "tx-jan-salary",
        postedAt: "2026-01-05T12:00:00Z",
        amountCents: 300_000,
        payee: "EMPLOYER",
        memo: "Jan payroll",
        categoryId: salaryId,
      },
      {
        fitid: "tx-jan-groceries-early",
        postedAt: "2026-01-10T12:00:00Z",
        amountCents: -6_000,
        payee: "COOP",
        memo: "Produce",
        categoryId: groceriesId,
      },
      {
        fitid: "tx-jan-dining",
        postedAt: "2026-01-15T12:00:00Z",
        amountCents: -3_000,
        payee: "BISTRO",
        memo: "Dinner",
        categoryId: diningId,
      },
      {
        fitid: "tx-jan-uncat",
        postedAt: "2026-01-20T12:00:00Z",
        amountCents: -1_000,
        payee: "CORNER SHOP",
        memo: "Snacks",
        categoryId: null,
      },
      {
        fitid: "tx-jan-transfer",
        postedAt: "2026-01-25T12:00:00Z",
        amountCents: -50_000,
        payee: "CARD PAYMENT",
        memo: "Transfer out",
        categoryId: transfersId,
        isTransfer: true,
      },
      {
        fitid: "tx-feb-midnight",
        postedAt: "2026-02-01T00:00:00.000Z",
        amountCents: -5_000,
        payee: "FEB GROCERY",
        memo: "Midnight boundary",
        categoryId: groceriesId,
      },
      {
        fitid: "tx-mar-dining",
        postedAt: "2026-03-04T12:00:00Z",
        amountCents: -2_000,
        payee: "CAFE",
        memo: "Coffee",
        categoryId: diningId,
      },
    ];

    for (const tx of fixtures) {
      insertTransactionIgnore(db, {
        accountId: acct.id,
        fitid: tx.fitid,
        amountCents: tx.amountCents,
        postedAt: tx.postedAt,
        payee: tx.payee,
        memo: tx.memo,
      });
      if (tx.categoryId !== null) {
        db.prepare(
          "UPDATE transactions SET category_id = ?, is_transfer = ? WHERE account_id = ? AND fitid = ?",
        ).run(tx.categoryId, tx.isTransfer ? 1 : 0, acct.id, tx.fitid);
      }
    }
  } finally {
    db.close();
  }
  return paths;
}

test("categoryBreakdown and listCategoryTransactions filter date ranges, calculate % spend, and exclude transfers", () => {
  const paths = setupMultiMonthBreakdownHome();
  const db = openDatabase(paths.dbPath);
  try {
    // Single-month breakdown (2026-01): Groceries -6000 (60%), Dining -3000 (30%), (uncategorized) -1000 (10%), Salary +300000 (null)
    const jan = categoryBreakdown(db, { from: "2026-01", to: "2026-01" });
    assert.equal(jan.totalSpendingCents, -10_000);
    assert.equal(jan.totalIncomeCents, 300_000);
    assert.deepEqual(jan.rows, [
      { categoryName: "Groceries", totalCents: -6_000, transactionCount: 1, spendingSharePct: 60 },
      { categoryName: "Dining", totalCents: -3_000, transactionCount: 1, spendingSharePct: 30 },
      { categoryName: null, totalCents: -1_000, transactionCount: 1, spendingSharePct: 10 },
      { categoryName: "Salary", totalCents: 300_000, transactionCount: 1, spendingSharePct: null },
    ]);

    // Multi-month range across 2026-01..2026-02 includes exact-midnight 2026-02-01T00:00:00.000Z tx
    const janFeb = categoryBreakdown(db, { from: "2026-01", to: "2026-02" });
    assert.equal(janFeb.totalSpendingCents, -15_000);
    const febGroceries = janFeb.rows.find((r) => r.categoryName === "Groceries");
    assert.deepEqual(febGroceries, {
      categoryName: "Groceries",
      totalCents: -11_000,
      transactionCount: 2,
      spendingSharePct: 73.3,
    });

    // Day-level range includes exact-midnight start bound and excludes transactions outside range
    const dayRange = categoryBreakdown(db, { from: "2026-02-01", to: "2026-02-01" });
    assert.equal(dayRange.totalSpendingCents, -5_000);
    assert.deepEqual(dayRange.rows, [
      { categoryName: "Groceries", totalCents: -5_000, transactionCount: 1, spendingSharePct: 100 },
    ]);

    // All-time breakdown excludes Transfers and rolls up Dec..Mar
    const all = categoryBreakdown(db);
    assert.equal(all.totalSpendingCents, -27_000);
    assert.equal(all.rows.some((r) => r.categoryName === "Transfers"), false);
    assert.equal(all.rows.find((r) => r.categoryName === "Groceries")?.totalCents, -21_000);

    // Drill-down: named category & uncategorized, ordered newest-first, excludes transfers
    const groceriesTxs = listCategoryTransactions(db, {
      categoryName: "Groceries",
      from: "2026-01",
      to: "2026-02",
    });
    assert.deepEqual(
      groceriesTxs.map((t) => t.fitid),
      ["tx-feb-midnight", "tx-jan-groceries-early"],
    );

    const uncatTxs = listCategoryTransactions(db, {
      categoryName: null,
      from: "2026-01",
      to: "2026-03",
    });
    assert.deepEqual(
      uncatTxs.map((t) => t.fitid),
      ["tx-jan-uncat"],
    );

    const transferTxs = listCategoryTransactions(db, { categoryName: "Transfers" });
    assert.deepEqual(transferTxs, []);

    for (const bad of [
      { from: "2026-13" },
      { to: "2026-02-30" },
      { from: "not-a-date" },
      { from: "2026-03", to: "2026-01" },
      { from: "2026-01-15", to: "2026-01-10" },
    ]) {
      assert.throws(() => categoryBreakdown(db, bad), InvalidDateRangeError);
      assert.throws(
        () => listCategoryTransactions(db, { categoryName: "Groceries", ...bad }),
        InvalidDateRangeError,
      );
    }
  } finally {
    db.close();
  }
});

test("HTTP breakdown, drill-down, validation, and /reflection UI markup", async () => {
  const paths = setupMultiMonthBreakdownHome();
  const started = await startAntibudgetServer({ home: paths.home, port: 0 });
  try {
    const breakdownRes = await fetch(
      `${started.url}/api/reports/breakdown?from=2026-01&to=2026-03`,
    );
    assert.equal(breakdownRes.status, 200);
    const breakdown = (await breakdownRes.json()) as {
      from: string | null;
      to: string | null;
      totalSpendingCents: number;
      rows: { categoryName: string | null; totalCents: number; spendingSharePct: number | null }[];
    };
    assert.equal(breakdown.from, "2026-01");
    assert.equal(breakdown.to, "2026-03");
    assert.equal(breakdown.totalSpendingCents, -17_000);
    assert.equal(
      breakdown.rows.find((r) => r.categoryName === "Dining")?.totalCents,
      -5_000,
    );

    const monthAliasRes = await fetch(`${started.url}/api/reports/breakdown?month=2026-01`);
    assert.equal(monthAliasRes.status, 200);
    const monthAlias = (await monthAliasRes.json()) as { totalSpendingCents: number };
    assert.equal(monthAlias.totalSpendingCents, -10_000);

    const catTxRes = await fetch(
      `${started.url}/api/reports/breakdown/transactions?category=Dining&from=2026-01&to=2026-03`,
    );
    assert.equal(catTxRes.status, 200);
    const catTx = (await catTxRes.json()) as { transactions: { fitid: string }[] };
    assert.deepEqual(
      catTx.transactions.map((t) => t.fitid),
      ["tx-mar-dining", "tx-jan-dining"],
    );

    const uncatTxRes = await fetch(
      `${started.url}/api/reports/breakdown/transactions?uncategorized=1&from=2026-01&to=2026-03`,
    );
    assert.equal(uncatTxRes.status, 200);
    const uncatTx = (await uncatTxRes.json()) as {
      categoryName: string | null;
      transactions: { fitid: string }[];
    };
    assert.equal(uncatTx.categoryName, null);
    assert.deepEqual(
      uncatTx.transactions.map((t) => t.fitid),
      ["tx-jan-uncat"],
    );

    for (const badUrl of [
      `${started.url}/api/reports/breakdown?from=2026-03&to=2026-01`,
      `${started.url}/api/reports/breakdown?month=2026-01&from=2026-01`,
      `${started.url}/api/reports/breakdown?from=2026-02-30`,
      `${started.url}/api/reports/breakdown/transactions`,
      `${started.url}/api/reports/breakdown/transactions?category=Dining&uncategorized=1`,
    ]) {
      const badRes = await fetch(badUrl);
      assert.equal(badRes.status, 400);
    }

    const htmlRes = await fetch(`${started.url}/reflection`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /data-preset="last-3-months"/);
    assert.match(html, /id="range-from"/);
    assert.match(html, /id="range-to"/);
    assert.match(html, /% Spend/);
    assert.match(html, /id="drilldown-panel"/);
    assert.match(html, /id="income-expense-table"/);
    assert.match(html, /data-matrix-months="6"/);
  } finally {
    await new Promise<void>((resolve, reject) => {
      started.server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

test("incomeExpenseCategoryMatrix groups income/expenses by month, computes totals/averages, windows months, and excludes transfers", () => {
  const paths = setupMultiMonthBreakdownHome();
  const db = openDatabase(paths.dbPath);
  try {
    // All months: 2025-12, 2026-01, 2026-02, 2026-03 (4 months)
    const full = incomeExpenseCategoryMatrix(db);
    assert.deepEqual(full.months, ["2025-12", "2026-01", "2026-02", "2026-03"]);
    assert.deepEqual(full.incomeRows, [
      {
        categoryName: "Salary",
        monthlyCents: [0, 300_000, 0, 0],
        totalCents: 300_000,
        averageCents: 75_000,
      },
    ]);
    assert.deepEqual(full.expenseRows, [
      {
        categoryName: "Groceries",
        monthlyCents: [-10_000, -6_000, -5_000, 0],
        totalCents: -21_000,
        averageCents: -5_250,
      },
      {
        categoryName: "Dining",
        monthlyCents: [0, -3_000, 0, -2_000],
        totalCents: -5_000,
        averageCents: -1_250,
      },
      {
        categoryName: null,
        monthlyCents: [0, -1_000, 0, 0],
        totalCents: -1_000,
        averageCents: -250,
      },
    ]);
    assert.equal(
      full.expenseRows.some((r) => r.categoryName === "Transfers"),
      false,
    );
    assert.deepEqual(full.incomeSubtotalByMonth, [0, 300_000, 0, 0]);
    assert.equal(full.incomeTotalCents, 300_000);
    assert.equal(full.incomeAverageCents, 75_000);
    assert.deepEqual(full.expenseSubtotalByMonth, [-10_000, -10_000, -5_000, -2_000]);
    assert.equal(full.expenseTotalCents, -27_000);
    assert.equal(full.expenseAverageCents, -6_750);
    assert.deepEqual(full.netByMonth, [-10_000, 290_000, -5_000, -2_000]);
    assert.equal(full.netTotalCents, 273_000);
    assert.equal(full.netAverageCents, 68_250);

    // Windowed to last 2 months (2026-02, 2026-03): omits Salary and (uncategorized) which had 0 tx in window
    const lastTwo = incomeExpenseCategoryMatrix(db, { months: 2 });
    assert.deepEqual(lastTwo.months, ["2026-02", "2026-03"]);
    assert.deepEqual(lastTwo.incomeRows, []);
    assert.deepEqual(lastTwo.expenseRows, [
      {
        categoryName: "Groceries",
        monthlyCents: [-5_000, 0],
        totalCents: -5_000,
        averageCents: -2_500,
      },
      {
        categoryName: "Dining",
        monthlyCents: [0, -2_000],
        totalCents: -2_000,
        averageCents: -1_000,
      },
    ]);
    assert.deepEqual(lastTwo.netByMonth, [-5_000, -2_000]);
    assert.equal(lastTwo.netTotalCents, -7_000);
    assert.equal(lastTwo.netAverageCents, -3_500);

    for (const badMonths of [0, -1, 1.5, 121]) {
      assert.throws(
        () => incomeExpenseCategoryMatrix(db, { months: badMonths }),
        InvalidDateRangeError,
      );
    }
  } finally {
    db.close();
  }
});

test("GET /api/reports/income-expense supports all, windowed months, and 400 validation", async () => {
  const paths = setupMultiMonthBreakdownHome();
  const started = await startAntibudgetServer({ home: paths.home, port: 0 });
  try {
    const allRes = await fetch(`${started.url}/api/reports/income-expense?months=all`);
    assert.equal(allRes.status, 200);
    const allBody = (await allRes.json()) as {
      months: string[];
      incomeTotalCents: number;
      expenseTotalCents: number;
      netTotalCents: number;
    };
    assert.deepEqual(allBody.months, ["2025-12", "2026-01", "2026-02", "2026-03"]);
    assert.equal(allBody.incomeTotalCents, 300_000);
    assert.equal(allBody.expenseTotalCents, -27_000);
    assert.equal(allBody.netTotalCents, 273_000);

    const winRes = await fetch(`${started.url}/api/reports/income-expense?months=2`);
    assert.equal(winRes.status, 200);
    const winBody = (await winRes.json()) as { months: string[]; netTotalCents: number };
    assert.deepEqual(winBody.months, ["2026-02", "2026-03"]);
    assert.equal(winBody.netTotalCents, -7_000);

    for (const badQuery of ["", "   ", "0", "-2", "abc", "121"]) {
      const badRes = await fetch(
        `${started.url}/api/reports/income-expense?months=${encodeURIComponent(badQuery)}`,
      );
      assert.equal(badRes.status, 400);
    }

    // Gap month + separate uncategorized credit/debit flows
    const db = openDatabase(paths.dbPath);
    try {
      const acct = upsertAccount(db, "acct-main", 500_000);
      insertTransactionIgnore(db, {
        accountId: acct.id,
        fitid: "tx-may-uncat-in",
        amountCents: 20_000,
        postedAt: "2026-05-02T12:00:00Z",
        payee: "REWARD",
        memo: "Uncat inflow",
      });
      insertTransactionIgnore(db, {
        accountId: acct.id,
        fitid: "tx-may-uncat-out",
        amountCents: -5_000,
        postedAt: "2026-05-03T12:00:00Z",
        payee: "KIOSK",
        memo: "Uncat outflow",
      });
      const gapWindow = incomeExpenseCategoryMatrix(db, { months: 2 });
      assert.deepEqual(gapWindow.months, ["2026-04", "2026-05"]);
      assert.equal(gapWindow.incomeRows.length, 1);
      assert.equal(gapWindow.incomeRows[0].categoryName, null);
      assert.deepEqual(gapWindow.incomeRows[0].monthlyCents, [0, 20_000]);
      assert.equal(gapWindow.expenseRows.length, 1);
      assert.equal(gapWindow.expenseRows[0].categoryName, null);
      assert.deepEqual(gapWindow.expenseRows[0].monthlyCents, [0, -5_000]);
      assert.equal(gapWindow.netTotalCents, 15_000);

      // December 9999 boundary: terminates cleanly and includes 9999-12 timestamps
      insertTransactionIgnore(db, {
        accountId: acct.id,
        fitid: "tx-9999-12",
        amountCents: 42_000,
        postedAt: "9999-12-31T23:59:59Z",
        payee: "FAR_FUTURE",
        memo: "Edge year",
      });
      const edgeMatrix = incomeExpenseCategoryMatrix(db, { months: 1 });
      assert.deepEqual(edgeMatrix.months, ["9999-12"]);
      assert.equal(edgeMatrix.incomeTotalCents, 42_000);
      assert.equal(edgeMatrix.netTotalCents, 42_000);
    } finally {
      db.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      started.server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

test("GET /api/reports/net-worth and PUT /api/accounts/name return account balances, carry-forward history, and UI markup", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-networth-"));
  try {
    const paths = resolvePaths({ home: tmpHome, createDirs: true });
    const db = openDatabase(paths.dbPath);
    try {
      const chk = upsertAccount(db, "chk-01", 150_000);
      const sav = upsertAccount(db, "sav-01", 500_000);
      upsertAccountBalanceSnapshot(db, chk.id, 100_000, "2026-01-31T00:00:00.000Z");
      upsertAccountBalanceSnapshot(db, sav.id, 500_000, "2026-03-10T00:00:00.000Z");
      upsertAccountBalanceSnapshot(db, chk.id, 150_000, "2026-03-01T00:00:00.000Z");
    } finally {
      db.close();
    }

    const started = await startAntibudgetServer({ home: paths.home, port: 0 });
    try {
      const renameRes = await fetch(`${started.url}/api/accounts/name`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ acctId: "chk-01", name: "Main Checking" }),
      });
      assert.equal(renameRes.status, 200);

      const nwRes = await fetch(`${started.url}/api/reports/net-worth`);
      assert.equal(nwRes.status, 200);
      const nw = (await nwRes.json()) as {
        totalCents: number;
        accounts: {
          acctId: string;
          name: string | null;
          ledgerBalanceCents: number | null;
          balanceAsOf: string | null;
        }[];
        history: { month: string; totalCents: number; accounts: { acctId: string }[] }[];
      };
      assert.equal(nw.totalCents, 650_000);
      const chkRow = nw.accounts.find((a) => a.acctId === "chk-01");
      assert.equal(chkRow?.name, "Main Checking");
      assert.equal(chkRow?.balanceAsOf, "2026-03-01T00:00:00.000Z");

      // Includes carried-forward gap month 2026-02 between 2026-01 and 2026-03
      assert.deepEqual(
        nw.history.map((p) => ({ month: p.month, totalCents: p.totalCents })),
        [
          { month: "2026-01", totalCents: 100_000 },
          { month: "2026-02", totalCents: 100_000 },
          { month: "2026-03", totalCents: 650_000 },
        ],
      );

      const clearRes = await fetch(`${started.url}/api/accounts/name`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ acctId: "chk-01", name: "   " }),
      });
      assert.equal(clearRes.status, 200);
      assert.equal(((await clearRes.json()) as { name: string | null }).name, null);

      const missingRes = await fetch(`${started.url}/api/accounts/name`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ acctId: "missing-acct", name: "Foo" }),
      });
      assert.equal(missingRes.status, 404);

      const badRes = await fetch(`${started.url}/api/accounts/name`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ acctId: "", name: 123 }),
      });
      assert.equal(badRes.status, 400);

      const htmlRes = await fetch(`${started.url}/reflection`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.match(html, /id="account-balances-table"/);
      assert.match(html, /id="net-worth-history"/);
    } finally {
      await new Promise<void>((resolve, reject) => {
        started.server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("GET /api/transactions, GET /api/accounts, PUT /api/transactions/transfer, undo/redo, and /triage UI markup", async () => {
  const paths = setupMultiMonthBreakdownHome();
  const db = openDatabase(paths.dbPath);
  try {
    const sav = upsertAccount(db, "acct-sav", 200_000);
    const utilities = getOrCreateCategory(db, "Utilities");
    insertTransactionIgnore(db, {
      accountId: sav.id,
      fitid: "tx-sav-xfer",
      amountCents: -50_000,
      postedAt: "2026-02-15T12:00:00Z",
      payee: "E-TRANSFER",
      memo: "Savings move",
    });
    db.prepare(
      "UPDATE transactions SET category_id = ?, is_transfer = 1 WHERE account_id = ? AND fitid = ?",
    ).run(utilities, sav.id, "tx-sav-xfer");
    db.prepare(
      "UPDATE transactions SET memo = 'Whole Foods Market' WHERE fitid = 'tx-jan-groceries-early'",
    ).run();
  } finally {
    db.close();
  }

  const started = await startAntibudgetServer({ home: paths.home, port: 0 });
  try {
    const acctRes = await fetch(`${started.url}/api/accounts`);
    assert.equal(acctRes.status, 200);
    const acctBody = (await acctRes.json()) as { accounts: { acctId: string }[] };
    assert.deepEqual(
      acctBody.accounts.map((a) => a.acctId),
      ["acct-main", "acct-sav"],
    );

    const allRes = await fetch(`${started.url}/api/transactions`);
    assert.equal(allRes.status, 200);
    const allBody = (await allRes.json()) as {
      transactions: { fitid: string; acctId: string; isTransfer: boolean }[];
    };
    assert.ok(allBody.transactions.some((t) => t.fitid === "tx-sav-xfer" && t.isTransfer));

    const qMemoRes = await fetch(`${started.url}/api/transactions?q=Whole+Foods`);
    assert.equal(qMemoRes.status, 200);
    assert.deepEqual(
      ((await qMemoRes.json()) as { transactions: { fitid: string }[] }).transactions.map(
        (t) => t.fitid,
      ),
      ["tx-jan-groceries-early"],
    );

    const xferOnlyRes = await fetch(
      `${started.url}/api/transactions?account=acct-sav&month=2026-02&category=Utilities&transfer=only`,
    );
    assert.equal(xferOnlyRes.status, 200);
    assert.deepEqual(
      ((await xferOnlyRes.json()) as { transactions: { fitid: string }[] }).transactions.map(
        (t) => t.fitid,
      ),
      ["tx-sav-xfer"],
    );

    const excludeXferRes = await fetch(`${started.url}/api/transactions?transfer=exclude`);
    assert.equal(excludeXferRes.status, 200);
    const excludeBody = (await excludeXferRes.json()) as { transactions: { fitid: string }[] };
    assert.ok(!excludeBody.transactions.some((t) => t.fitid === "tx-sav-xfer"));

    const uncatRes = await fetch(`${started.url}/api/transactions?uncategorized=1`);
    assert.equal(uncatRes.status, 200);
    assert.deepEqual(
      ((await uncatRes.json()) as { transactions: { fitid: string }[] }).transactions.map(
        (t) => t.fitid,
      ),
      ["tx-jan-uncat"],
    );

    // Re-categorize already-categorized transaction & toggle transfer via HTTP, then undo/redo both
    const recatRes = await fetch(`${started.url}/api/transactions/category`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        acctId: "acct-main",
        fitid: "tx-jan-groceries-early",
        categoryName: "Household",
      }),
    });
    assert.equal(recatRes.status, 200);

    const xferRes = await fetch(`${started.url}/api/transactions/transfer`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        acctId: "acct-main",
        fitid: "tx-jan-groceries-early",
        isTransfer: true,
      }),
    });
    assert.equal(xferRes.status, 200);

    const updatedRes = await fetch(`${started.url}/api/transactions?q=Whole+Foods`);
    const updatedTx = (
      (await updatedRes.json()) as {
        transactions: { categoryName: string | null; isManualOverride: boolean; isTransfer: boolean }[];
      }
    ).transactions[0];
    assert.equal(updatedTx.categoryName, "Household");
    assert.equal(updatedTx.isManualOverride, true);
    assert.equal(updatedTx.isTransfer, true);

    const undo1 = await fetch(`${started.url}/api/history/undo`, { method: "POST" });
    assert.equal(undo1.status, 200);
    const undo2 = await fetch(`${started.url}/api/history/undo`, { method: "POST" });
    assert.equal(undo2.status, 200);
    const revertedTx = (
      (await (await fetch(`${started.url}/api/transactions?q=Whole+Foods`)).json()) as {
        transactions: { categoryName: string | null; isManualOverride: boolean; isTransfer: boolean }[];
      }
    ).transactions[0];
    assert.equal(revertedTx.categoryName, "Groceries");
    assert.equal(revertedTx.isManualOverride, false);
    assert.equal(revertedTx.isTransfer, false);

    const redo1 = await fetch(`${started.url}/api/history/redo`, { method: "POST" });
    assert.equal(redo1.status, 200);
    const redo2 = await fetch(`${started.url}/api/history/redo`, { method: "POST" });
    assert.equal(redo2.status, 200);
    const redoneTx = (
      (await (await fetch(`${started.url}/api/transactions?q=Whole+Foods`)).json()) as {
        transactions: { categoryName: string | null; isTransfer: boolean }[];
      }
    ).transactions[0];
    assert.equal(redoneTx.categoryName, "Household");
    assert.equal(redoneTx.isTransfer, true);

    // Validation & 404 errors
    for (const badUrl of [
      `${started.url}/api/transactions?category=Dining&uncategorized=1`,
      `${started.url}/api/transactions?month=2026-13`,
      `${started.url}/api/transactions?month=`,
      `${started.url}/api/transactions?transfer=bogus`,
      `${started.url}/api/transactions?uncategorized=maybe`,
    ]) {
      assert.equal((await fetch(badUrl)).status, 400);
    }

    const badTransferRes = await fetch(`${started.url}/api/transactions/transfer`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ acctId: "acct-main", fitid: "tx-jan-groceries", isTransfer: "yes" }),
    });
    assert.equal(badTransferRes.status, 400);

    const missingTransferRes = await fetch(`${started.url}/api/transactions/transfer`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ acctId: "acct-main", fitid: "nope", isTransfer: true }),
    });
    assert.equal(missingTransferRes.status, 404);

    const triageHtml = await (await fetch(`${started.url}/triage`)).text();
    assert.match(triageHtml, /data-mode="all"/);
    assert.match(triageHtml, /id="text-filter"/);
    assert.match(triageHtml, /id="account-filter"/);
    assert.match(triageHtml, /id="month-filter"/);
    assert.match(triageHtml, /id="category-filter"/);
    assert.match(triageHtml, /id="transfer-filter"/);
    assert.match(triageHtml, /id="run-categorize"/);
    assert.match(triageHtml, /<th>Rule<\/th>/);
  } finally {
    await new Promise<void>((resolve, reject) => {
      started.server.close((err) => (err ? reject(err) : resolve()));
    });
    fs.rmSync(paths.home, { recursive: true, force: true });
  }
});

test("POST /api/categorize applies rules respecting manual override with undo/redo, and POST /api/rules saves payee rules", async () => {
  const paths = resolvePaths({
    home: fs.mkdtempSync(path.join(os.tmpdir(), "antibudget-categorize-api-")),
    createDirs: true,
  });

  const db = openDatabase(paths.dbPath);
  const acct = upsertAccount(db, "acct-1", 100_000);
  const manualCatId = getOrCreateCategory(db, "ManualOverrideCat");
  for (const tx of [
    {
      accountId: acct.id,
      fitid: "tx-rule-match",
      postedAt: "2026-03-02",
      amountCents: -2500,
      trntype: "DEBIT",
      payee: "FRESH MARKET #12",
      memo: "Groceries",
    },
    {
      accountId: acct.id,
      fitid: "tx-manual-protected",
      postedAt: "2026-03-03",
      amountCents: -1800,
      trntype: "DEBIT",
      payee: "FRESH MARKET #99",
      memo: "Manual override",
    },
    {
      accountId: acct.id,
      fitid: "tx-new-rule-target",
      postedAt: "2026-03-04",
      amountCents: -1200,
      trntype: "DEBIT",
      payee: "ROASTERS COFFEE",
      memo: "Latte",
    },
  ]) {
    insertTransactionIgnore(db, tx);
  }
  db.prepare(
    "UPDATE transactions SET category_id = ?, is_manual_override = 1 WHERE account_id = ? AND fitid = ?",
  ).run(manualCatId, acct.id, "tx-manual-protected");
  db.close();

  fs.writeFileSync(
    paths.rulesPath,
    `# Existing comment\nrules:\n  - category: Groceries\n    payee_contains: FRESH MARKET\n`,
    "utf8",
  );

  const started = await startAntibudgetServer({ port: 0, home: paths.home });
  try {
    // 1. POST /api/categorize applies rules and protects is_manual_override = 1
    const catRes = await fetch(`${started.url}/api/categorize`, { method: "POST" });
    assert.equal(catRes.status, 200);
    const catBody = (await catRes.json()) as {
      ok: boolean;
      rulesLoaded: number;
      transactionsConsidered: number;
      transactionsUpdated: number;
    };
    assert.equal(catBody.ok, true);
    assert.equal(catBody.rulesLoaded, 1);
    assert.equal(catBody.transactionsConsidered, 3);
    assert.equal(catBody.transactionsUpdated, 1);

    const txRes = await fetch(`${started.url}/api/transactions`);
    const txs = (
      (await txRes.json()) as {
        transactions: { fitid: string; categoryName: string | null; isManualOverride: boolean }[];
      }
    ).transactions;
    const byFitid = new Map(txs.map((t) => [t.fitid, t]));
    assert.equal(byFitid.get("tx-rule-match")?.categoryName, "Groceries");
    assert.equal(byFitid.get("tx-rule-match")?.isManualOverride, false);
    assert.equal(byFitid.get("tx-manual-protected")?.categoryName, "ManualOverrideCat");
    assert.equal(byFitid.get("tx-manual-protected")?.isManualOverride, true);
    assert.equal(byFitid.get("tx-new-rule-target")?.categoryName, null);

    // 2. Undo and redo the categorize event
    const statusBeforeUndo = (await (
      await fetch(`${started.url}/api/history/status`)
    ).json()) as { canUndo: boolean; undoLabel: string | null };
    assert.equal(statusBeforeUndo.canUndo, true);
    assert.match(statusBeforeUndo.undoLabel ?? "", /Re-categorize 1 transaction/);

    const undoRes = await fetch(`${started.url}/api/history/undo`, { method: "POST" });
    assert.equal(undoRes.status, 200);
    const afterUndoTxs = (
      (await (await fetch(`${started.url}/api/transactions`)).json()) as {
        transactions: { fitid: string; categoryName: string | null }[];
      }
    ).transactions;
    assert.equal(
      afterUndoTxs.find((t) => t.fitid === "tx-rule-match")?.categoryName,
      null,
    );

    const redoRes = await fetch(`${started.url}/api/history/redo`, { method: "POST" });
    assert.equal(redoRes.status, 200);
    const afterRedoTxs = (
      (await (await fetch(`${started.url}/api/transactions`)).json()) as {
        transactions: { fitid: string; categoryName: string | null }[];
      }
    ).transactions;
    assert.equal(
      afterRedoTxs.find((t) => t.fitid === "tx-rule-match")?.categoryName,
      "Groceries",
    );

    // 3. POST /api/rules appends a payee_contains rule without corrupting existing rules
    const badRuleRes = await fetch(`${started.url}/api/rules`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ category: "", payeeContains: "ROASTERS" }),
    });
    assert.equal(badRuleRes.status, 400);

    const saveRuleRes = await fetch(`${started.url}/api/rules`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ category: "Coffee", payeeContains: "ROASTERS COFFEE" }),
    });
    assert.equal(saveRuleRes.status, 200);
    const saveRuleBody = (await saveRuleRes.json()) as {
      ok: boolean;
      added: boolean;
      rulesCount: number;
    };
    assert.equal(saveRuleBody.ok, true);
    assert.equal(saveRuleBody.added, true);
    assert.equal(saveRuleBody.rulesCount, 2);

    const rulesText = fs.readFileSync(paths.rulesPath, "utf8");
    assert.match(rulesText, /# Existing comment/);
    assert.match(rulesText, /FRESH MARKET/);
    assert.match(rulesText, /ROASTERS COFFEE/);

    // 4. Re-running POST /api/categorize now picks up the newly saved rule
    const catRes2 = await fetch(`${started.url}/api/categorize`, { method: "POST" });
    assert.equal(catRes2.status, 200);
    const catBody2 = (await catRes2.json()) as { transactionsUpdated: number; rulesLoaded: number };
    assert.equal(catBody2.rulesLoaded, 2);
    assert.equal(catBody2.transactionsUpdated, 1);

    const finalTxs = (
      (await (await fetch(`${started.url}/api/transactions`)).json()) as {
        transactions: { fitid: string; categoryName: string | null }[];
      }
    ).transactions;
    assert.equal(finalTxs.find((t) => t.fitid === "tx-new-rule-target")?.categoryName, "Coffee");
  } finally {
    await new Promise<void>((resolve, reject) => {
      started.server.close((err) => (err ? reject(err) : resolve()));
    });
    fs.rmSync(paths.home, { recursive: true, force: true });
  }
});
