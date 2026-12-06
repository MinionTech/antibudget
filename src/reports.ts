import type { AntibudgetDb } from "./db.js";
import { listAllTransactions } from "./db.js";
import { findMatchingRules, loadRulesFromPath } from "./rules.js";

export interface MonthlyCategoryRollupRow {
  month: string;
  categoryName: string | null;
  totalCents: number;
  transactionCount: number;
}

export class InvalidDateRangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidDateRangeError";
  }
}

export interface DateRangeFilter {
  from?: string;
  to?: string;
}

export interface CategoryBreakdownRow {
  categoryName: string | null;
  totalCents: number;
  transactionCount: number;
  spendingSharePct: number | null;
}

export interface CategoryBreakdownReport {
  from: string | null;
  to: string | null;
  totalSpendingCents: number;
  totalIncomeCents: number;
  rows: CategoryBreakdownRow[];
}

export interface CategoryTransactionRow {
  acctId: string;
  fitid: string;
  postedAt: string;
  payee: string | null;
  memo: string | null;
  amountCents: number;
  categoryName: string | null;
}

export interface IncomeExpenseMatrixRow {
  categoryName: string | null;
  monthlyCents: number[];
  totalCents: number;
  averageCents: number;
}

export interface IncomeExpenseMatrixReport {
  months: string[];
  incomeRows: IncomeExpenseMatrixRow[];
  expenseRows: IncomeExpenseMatrixRow[];
  incomeSubtotalByMonth: number[];
  incomeTotalCents: number;
  incomeAverageCents: number;
  expenseSubtotalByMonth: number[];
  expenseTotalCents: number;
  expenseAverageCents: number;
  netByMonth: number[];
  netTotalCents: number;
  netAverageCents: number;
}

export interface MonthlyCashflowRow {
  month: string;
  incomeCents: number;
  expenseCents: number;
  netCents: number;
}

export interface NetWorthHistoryAccount {
  acctId: string;
  name: string | null;
  balanceCents: number;
  asOf: string;
}

export interface NetWorthHistoryPoint {
  month: string;
  totalCents: number;
  accounts: NetWorthHistoryAccount[];
}

/** Compute carry-forward monthly Net Worth snapshots from stored account balance history. */
export function monthlyNetWorthSeries(db: AntibudgetDb): NetWorthHistoryPoint[] {
  const rows = db
    .prepare(
      `
    SELECT
      a.acct_id AS acctId,
      a.name AS name,
      s.balance_cents AS balanceCents,
      s.as_of AS asOf
    FROM account_balance_snapshots s
    JOIN accounts a ON a.id = s.account_id
    ORDER BY s.as_of ASC, s.id ASC
  `,
    )
    .all() as unknown as NetWorthHistoryAccount[];

  if (rows.length === 0) {
    return [];
  }

  const latestByAcct = new Map<string, NetWorthHistoryAccount>();
  const points: NetWorthHistoryPoint[] = [];
  let currentMonth = rows[0].asOf.slice(0, 7);

  const flushMonth = (month: string): void => {
    const accounts = [...latestByAcct.values()]
      .sort((a, b) => a.acctId.localeCompare(b.acctId))
      .map((a) => ({ ...a }));
    const totalCents = accounts.reduce((sum, a) => sum + a.balanceCents, 0);
    points.push({ month, totalCents, accounts });
  };

  for (const row of rows) {
    const month = row.asOf.slice(0, 7);
    const targetOrd = monthOrdinal(month);
    while (monthOrdinal(currentMonth) < targetOrd) {
      flushMonth(currentMonth);
      currentMonth = addCalendarMonths(currentMonth, 1);
    }
    latestByAcct.set(row.acctId, row);
  }
  flushMonth(currentMonth);

  return points;
}

export interface UncategorizedRow {
  acctId: string;
  fitid: string;
  postedAt: string;
  payee: string | null;
  memo: string | null;
  amountCents: number;
}

export interface TransactionListFilter {
  q?: string;
  acctId?: string;
  month?: string;
  category?: string;
  uncategorized?: boolean;
  transfer?: "all" | "only" | "exclude";
}

export interface FilteredTransactionRow {
  acctId: string;
  accountName: string | null;
  fitid: string;
  postedAt: string;
  payee: string | null;
  memo: string | null;
  amountCents: number;
  categoryName: string | null;
  isManualOverride: boolean;
  isTransfer: boolean;
}

export interface MultiHitRow {
  acctId: string;
  fitid: string;
  postedAt: string;
  payee: string | null;
  memo: string | null;
  amountCents: number;
  matchingCategories: string[];
}

function likePatternContains(raw: string): string {
  const escaped = raw.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
  return `%${escaped}%`;
}

export function monthlyCategoryRollup(db: AntibudgetDb, month?: string): MonthlyCategoryRollupRow[] {
  const filter = month
    ? db.prepare(
        `
    SELECT
      strftime('%Y-%m', t.posted_at) AS month,
      c.name AS categoryName,
      SUM(t.amount_cents) AS totalCents,
      COUNT(*) AS transactionCount
    FROM transactions t
    LEFT JOIN categories c ON c.id = t.category_id
    WHERE t.is_transfer = 0
      AND strftime('%Y-%m', t.posted_at) = ?
    GROUP BY month, c.name
    ORDER BY month, totalCents
  `,
      )
    : db.prepare(
        `
    SELECT
      strftime('%Y-%m', t.posted_at) AS month,
      c.name AS categoryName,
      SUM(t.amount_cents) AS totalCents,
      COUNT(*) AS transactionCount
    FROM transactions t
    LEFT JOIN categories c ON c.id = t.category_id
    WHERE t.is_transfer = 0
    GROUP BY month, c.name
    ORDER BY month, totalCents
  `,
      );

  const rows = (month ? filter.all(month) : filter.all()) as unknown as MonthlyCategoryRollupRow[];
  return rows;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function parseDateBound(raw: string, bound: "start" | "end"): string {
  const trimmed = raw.trim();
  const monthMatch = /^(\d{4})-(\d{2})$/.exec(trimmed);
  if (monthMatch) {
    const year = Number.parseInt(monthMatch[1], 10);
    const month = Number.parseInt(monthMatch[2], 10);
    if (month < 1 || month > 12) {
      throw new InvalidDateRangeError(`Invalid date bound: ${raw}`);
    }
    if (bound === "start") {
      return `${monthMatch[1]}-${monthMatch[2]}-01`;
    }
    if (year === 9999 && month === 12) {
      return "9999-12-32";
    }
    const nextMonth = month === 12 ? 1 : month + 1;
    const nextYear = month === 12 ? year + 1 : year;
    return `${String(nextYear).padStart(4, "0")}-${pad2(nextMonth)}-01`;
  }

  const dayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dayMatch) {
    const year = Number.parseInt(dayMatch[1], 10);
    const month = Number.parseInt(dayMatch[2], 10);
    const day = Number.parseInt(dayMatch[3], 10);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31 ||
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) {
      throw new InvalidDateRangeError(`Invalid date bound: ${raw}`);
    }
    if (bound === "start") {
      return trimmed;
    }
    const nextDay = new Date(date.getTime() + 86_400_000);
    if (nextDay.getUTCFullYear() > 9999) {
      return "9999-12-32";
    }
    return `${String(nextDay.getUTCFullYear()).padStart(4, "0")}-${pad2(nextDay.getUTCMonth() + 1)}-${pad2(nextDay.getUTCDate())}`;
  }

  throw new InvalidDateRangeError(`Invalid date bound: ${raw}`);
}

function resolveDateRangeBounds(filter: DateRangeFilter): {
  from: string | null;
  to: string | null;
  startInclusive: string | null;
  endExclusive: string | null;
} {
  const from = filter.from?.trim() || null;
  const to = filter.to?.trim() || null;
  const startInclusive = from ? parseDateBound(from, "start") : null;
  const endExclusive = to ? parseDateBound(to, "end") : null;
  if (startInclusive !== null && endExclusive !== null && startInclusive >= endExclusive) {
    throw new InvalidDateRangeError("from date must not be after to date");
  }
  return { from, to, startInclusive, endExclusive };
}

function buildDateWhereClauses(bounds: {
  startInclusive: string | null;
  endExclusive: string | null;
}): { sql: string; params: string[] } {
  const clauses: string[] = [];
  const params: string[] = [];
  if (bounds.startInclusive !== null) {
    clauses.push("AND t.posted_at >= ?");
    params.push(bounds.startInclusive);
  }
  if (bounds.endExclusive !== null) {
    clauses.push("AND t.posted_at < ?");
    params.push(bounds.endExclusive);
  }
  return { sql: clauses.join("\n      "), params };
}

/** Aggregate non-transfer category totals and percentage share over a date range. */
export function categoryBreakdown(
  db: AntibudgetDb,
  filter: DateRangeFilter = {},
): CategoryBreakdownReport {
  const bounds = resolveDateRangeBounds(filter);
  const dateFilter = buildDateWhereClauses(bounds);

  const rawRows = db
    .prepare(
      `
    SELECT
      c.name AS categoryName,
      SUM(t.amount_cents) AS totalCents,
      COUNT(*) AS transactionCount
    FROM transactions t
    LEFT JOIN categories c ON c.id = t.category_id
    WHERE t.is_transfer = 0
      ${dateFilter.sql}
    GROUP BY c.name
    ORDER BY totalCents ASC, COALESCE(c.name, '') ASC
  `,
    )
    .all(...dateFilter.params) as unknown as {
    categoryName: string | null;
    totalCents: number;
    transactionCount: number;
  }[];

  const totalSpendingCents = rawRows
    .filter((r) => r.totalCents < 0)
    .reduce((sum, r) => sum + r.totalCents, 0);
  const totalIncomeCents = rawRows
    .filter((r) => r.totalCents > 0)
    .reduce((sum, r) => sum + r.totalCents, 0);

  const rows: CategoryBreakdownRow[] = rawRows.map((row) => ({
    categoryName: row.categoryName,
    totalCents: row.totalCents,
    transactionCount: row.transactionCount,
    spendingSharePct:
      row.totalCents < 0 && totalSpendingCents < 0
        ? Math.round((Math.abs(row.totalCents) / Math.abs(totalSpendingCents)) * 1000) / 10
        : null,
  }));

  return {
    from: bounds.from,
    to: bounds.to,
    totalSpendingCents,
    totalIncomeCents,
    rows,
  };
}

/** List non-transfer transactions for a category (or uncategorized when null) in a date range. */
export function listCategoryTransactions(
  db: AntibudgetDb,
  options: { categoryName: string | null; from?: string; to?: string },
): CategoryTransactionRow[] {
  const bounds = resolveDateRangeBounds({ from: options.from, to: options.to });
  const dateFilter = buildDateWhereClauses(bounds);

  const categoryClause =
    options.categoryName === null ? "t.category_id IS NULL" : "c.name = ?";
  const params =
    options.categoryName === null
      ? dateFilter.params
      : [options.categoryName, ...dateFilter.params];

  return db
    .prepare(
      `
    SELECT
      a.acct_id AS acctId,
      t.fitid AS fitid,
      t.posted_at AS postedAt,
      t.payee AS payee,
      t.memo AS memo,
      t.amount_cents AS amountCents,
      c.name AS categoryName
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    LEFT JOIN categories c ON c.id = t.category_id
    WHERE t.is_transfer = 0
      AND ${categoryClause}
      ${dateFilter.sql}
    ORDER BY t.posted_at DESC, t.fitid ASC
  `,
    )
    .all(...params) as unknown as CategoryTransactionRow[];
}

function sumColumn(rows: IncomeExpenseMatrixRow[], monthCount: number): number[] {
  const totals = new Array<number>(monthCount).fill(0);
  for (const row of rows) {
    for (let i = 0; i < monthCount; i += 1) {
      totals[i] += row.monthlyCents[i];
    }
  }
  return totals;
}

function roundAverage(totalCents: number, monthCount: number): number {
  return monthCount > 0 ? Math.round(totalCents / monthCount) || 0 : 0;
}

function monthOrdinal(yyyyMm: string): number {
  const dash = yyyyMm.lastIndexOf("-");
  const yStr = yyyyMm.slice(0, dash);
  const mStr = yyyyMm.slice(dash + 1);
  return Number.parseInt(yStr, 10) * 12 + (Number.parseInt(mStr, 10) - 1);
}

function addCalendarMonths(yyyyMm: string, deltaMonths: number): string {
  const total = monthOrdinal(yyyyMm) + deltaMonths;
  const year = Math.floor(total / 12);
  const month = (((total % 12) + 12) % 12) + 1;
  const yearStr =
    year < 0 ? `-${String(Math.abs(year)).padStart(4, "0")}` : String(year).padStart(4, "0");
  return `${yearStr}-${pad2(month)}`;
}

function buildContiguousMonths(startMonth: string, endMonth: string): string[] {
  const result: string[] = [];
  let current = startMonth;
  const endOrd = monthOrdinal(endMonth);
  while (monthOrdinal(current) <= endOrd) {
    result.push(current);
    current = addCalendarMonths(current, 1);
  }
  return result;
}

/** Build a YNAB-style category-by-month Income vs. Expense matrix (excluding transfers). */
export function incomeExpenseCategoryMatrix(
  db: AntibudgetDb,
  options: { months?: number } = {},
): IncomeExpenseMatrixReport {
  if (
    options.months !== undefined &&
    (!Number.isInteger(options.months) || options.months < 1 || options.months > 120)
  ) {
    throw new InvalidDateRangeError("months must be an integer between 1 and 120");
  }

  const bounds = db
    .prepare(
      `
    SELECT
      MIN(strftime('%Y-%m', posted_at)) AS minMonth,
      MAX(strftime('%Y-%m', posted_at)) AS maxMonth
    FROM transactions
    WHERE is_transfer = 0
  `,
    )
    .get() as unknown as { minMonth: string | null; maxMonth: string | null };

  if (!bounds.minMonth || !bounds.maxMonth) {
    return {
      months: [],
      incomeRows: [],
      expenseRows: [],
      incomeSubtotalByMonth: [],
      incomeTotalCents: 0,
      incomeAverageCents: 0,
      expenseSubtotalByMonth: [],
      expenseTotalCents: 0,
      expenseAverageCents: 0,
      netByMonth: [],
      netTotalCents: 0,
      netAverageCents: 0,
    };
  }

  const windowStart =
    options.months !== undefined
      ? addCalendarMonths(bounds.maxMonth, -(options.months - 1))
      : bounds.minMonth;
  const startMonth =
    monthOrdinal(windowStart) > monthOrdinal(bounds.minMonth) ? windowStart : bounds.minMonth;
  const endMonth = bounds.maxMonth;
  const months = buildContiguousMonths(startMonth, endMonth);
  const monthCount = months.length;
  const monthIndex = new Map<string, number>(months.map((m, idx) => [m, idx]));

  const startInclusive = parseDateBound(startMonth, "start");
  const endExclusive = parseDateBound(endMonth, "end");

  // Keep uncategorized credits and debits separate so Income/Expense subtotals match cashflow;
  // named categories continue to net within the category.
  const rawRows = db
    .prepare(
      `
    SELECT
      strftime('%Y-%m', t.posted_at) AS month,
      c.name AS categoryName,
      CASE WHEN t.category_id IS NULL AND t.amount_cents < 0 THEN 1 ELSE 0 END AS isUncatDebit,
      SUM(t.amount_cents) AS totalCents
    FROM transactions t
    LEFT JOIN categories c ON c.id = t.category_id
    WHERE t.is_transfer = 0
      AND t.posted_at >= ?
      AND t.posted_at < ?
    GROUP BY month, c.name, isUncatDebit
    ORDER BY month ASC
  `,
    )
    .all(startInclusive, endExclusive) as unknown as {
    month: string;
    categoryName: string | null;
    isUncatDebit: number;
    totalCents: number;
  }[];

  const byCategory = new Map<
    string,
    { categoryName: string | null; monthlyCents: number[]; totalCents: number; isUncatDebit: number }
  >();

  for (const row of rawRows) {
    const idx = monthIndex.get(row.month);
    if (idx === undefined) {
      continue;
    }
    const key =
      row.categoryName === null
        ? row.isUncatDebit === 1
          ? "\0uncat_out"
          : "\0uncat_in"
        : `cat:${row.categoryName}`;
    let entry = byCategory.get(key);
    if (!entry) {
      entry = {
        categoryName: row.categoryName,
        monthlyCents: new Array<number>(monthCount).fill(0),
        totalCents: 0,
        isUncatDebit: row.isUncatDebit,
      };
      byCategory.set(key, entry);
    }
    entry.monthlyCents[idx] += row.totalCents;
    entry.totalCents += row.totalCents;
  }

  const incomeRows: IncomeExpenseMatrixRow[] = [];
  const expenseRows: IncomeExpenseMatrixRow[] = [];

  for (const entry of byCategory.values()) {
    const matrixRow: IncomeExpenseMatrixRow = {
      categoryName: entry.categoryName,
      monthlyCents: entry.monthlyCents,
      totalCents: entry.totalCents,
      averageCents: roundAverage(entry.totalCents, monthCount),
    };
    if (entry.categoryName === null) {
      if (entry.isUncatDebit === 0) {
        incomeRows.push(matrixRow);
      } else {
        expenseRows.push(matrixRow);
      }
    } else if (entry.totalCents > 0) {
      incomeRows.push(matrixRow);
    } else {
      expenseRows.push(matrixRow);
    }
  }

  incomeRows.sort(
    (a, b) =>
      b.totalCents - a.totalCents ||
      (a.categoryName ?? "").localeCompare(b.categoryName ?? ""),
  );
  expenseRows.sort(
    (a, b) =>
      a.totalCents - b.totalCents ||
      (a.categoryName ?? "").localeCompare(b.categoryName ?? ""),
  );

  const incomeSubtotalByMonth = sumColumn(incomeRows, monthCount);
  const expenseSubtotalByMonth = sumColumn(expenseRows, monthCount);
  const netByMonth = incomeSubtotalByMonth.map(
    (inc, i) => inc + expenseSubtotalByMonth[i],
  );

  const incomeTotalCents = incomeSubtotalByMonth.reduce((a, b) => a + b, 0);
  const expenseTotalCents = expenseSubtotalByMonth.reduce((a, b) => a + b, 0);
  const netTotalCents = incomeTotalCents + expenseTotalCents;

  return {
    months,
    incomeRows,
    expenseRows,
    incomeSubtotalByMonth,
    incomeTotalCents,
    incomeAverageCents: roundAverage(incomeTotalCents, monthCount),
    expenseSubtotalByMonth,
    expenseTotalCents,
    expenseAverageCents: roundAverage(expenseTotalCents, monthCount),
    netByMonth,
    netTotalCents,
    netAverageCents: roundAverage(netTotalCents, monthCount),
  };
}

export function monthlyIncomeExpenseSeries(db: AntibudgetDb): MonthlyCashflowRow[] {
  const rows = db
    .prepare(
      `
    SELECT
      strftime('%Y-%m', posted_at) AS month,
      SUM(CASE WHEN amount_cents > 0 THEN amount_cents ELSE 0 END) AS incomeCents,
      SUM(CASE WHEN amount_cents < 0 THEN amount_cents ELSE 0 END) AS expenseCents,
      SUM(amount_cents) AS netCents
    FROM transactions
    WHERE is_transfer = 0
    GROUP BY month
    ORDER BY month
  `,
    )
    .all() as unknown as MonthlyCashflowRow[];
  return rows;
}

export function listUncategorizedTransactions(
  db: AntibudgetDb,
  payeeFilter?: string,
): UncategorizedRow[] {
  const trimmed = payeeFilter?.trim();
  if (trimmed) {
    const pattern = likePatternContains(trimmed);
    return db
      .prepare(
        `
    SELECT
      a.acct_id AS acctId,
      t.fitid AS fitid,
      t.posted_at AS postedAt,
      t.payee AS payee,
      t.memo AS memo,
      t.amount_cents AS amountCents
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    WHERE t.category_id IS NULL
      AND (
        t.payee LIKE ? ESCAPE '\\'
        OR t.memo LIKE ? ESCAPE '\\'
      )
    ORDER BY t.posted_at, t.fitid
  `,
      )
      .all(pattern, pattern) as unknown as UncategorizedRow[];
  }
  return db
    .prepare(
      `
    SELECT
      a.acct_id AS acctId,
      t.fitid AS fitid,
      t.posted_at AS postedAt,
      t.payee AS payee,
      t.memo AS memo,
      t.amount_cents AS amountCents
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    WHERE t.category_id IS NULL
    ORDER BY t.posted_at, t.fitid
  `,
    )
    .all() as unknown as UncategorizedRow[];
}

/** Query transactions across all categories with optional text, account, month, category, and transfer filters. */
export function listFilteredTransactions(
  db: AntibudgetDb,
  filter: TransactionListFilter = {},
): FilteredTransactionRow[] {
  const trimmedCat = filter.category?.trim() || undefined;
  if (trimmedCat && filter.uncategorized) {
    throw new InvalidDateRangeError("Cannot filter by both category and uncategorized");
  }

  const clauses: string[] = [];
  const params: string[] = [];

  const trimmedQ = filter.q?.trim();
  if (trimmedQ) {
    const pattern = likePatternContains(trimmedQ);
    clauses.push("(t.payee LIKE ? ESCAPE '\\' OR t.memo LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }

  const trimmedAcct = filter.acctId?.trim();
  if (trimmedAcct) {
    clauses.push("a.acct_id = ?");
    params.push(trimmedAcct);
  }

  const trimmedMonth = filter.month?.trim();
  if (trimmedMonth) {
    if (!/^\d{4}-\d{2}$/.test(trimmedMonth)) {
      throw new InvalidDateRangeError(`Invalid month filter: ${trimmedMonth}`);
    }
    const startInclusive = parseDateBound(trimmedMonth, "start");
    const endExclusive = parseDateBound(trimmedMonth, "end");
    clauses.push("t.posted_at >= ? AND t.posted_at < ?");
    params.push(startInclusive, endExclusive);
  }

  if (filter.uncategorized) {
    clauses.push("t.category_id IS NULL");
  } else if (trimmedCat) {
    clauses.push("c.name = ?");
    params.push(trimmedCat);
  }

  if (filter.transfer !== undefined) {
    if (filter.transfer === "only") {
      clauses.push("t.is_transfer = 1");
    } else if (filter.transfer === "exclude") {
      clauses.push("t.is_transfer = 0");
    } else if (filter.transfer !== "all") {
      throw new InvalidDateRangeError(`Invalid transfer filter: ${String(filter.transfer)}`);
    }
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(
      `
    SELECT
      a.acct_id AS acctId,
      a.name AS accountName,
      t.fitid AS fitid,
      t.posted_at AS postedAt,
      t.payee AS payee,
      t.memo AS memo,
      t.amount_cents AS amountCents,
      c.name AS categoryName,
      t.is_manual_override AS isManualOverride,
      t.is_transfer AS isTransfer
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    LEFT JOIN categories c ON c.id = t.category_id
    ${whereSql}
    ORDER BY t.posted_at DESC, a.acct_id ASC, t.fitid ASC
  `,
    )
    .all(...params) as unknown as Array<
    Omit<FilteredTransactionRow, "isManualOverride" | "isTransfer"> & {
      isManualOverride: number;
      isTransfer: number;
    }
  >;

  return rows.map((row) => ({
    ...row,
    isManualOverride: row.isManualOverride === 1,
    isTransfer: row.isTransfer === 1,
  }));
}

export function listMultiHitTransactions(
  db: AntibudgetDb,
  rulesPath: string,
): MultiHitRow[] {
  const rules = loadRulesFromPath(rulesPath).rules;
  if (rules.length === 0) {
    return [];
  }
  const transactions = listAllTransactions(db);
  const multi: MultiHitRow[] = [];
  for (const tx of transactions) {
    const matches = findMatchingRules(rules, {
      payee: tx.payee,
      memo: tx.memo,
      amountCents: tx.amountCents,
    });
    if (matches.length > 1) {
      multi.push({
        acctId: tx.acctId,
        fitid: tx.fitid,
        postedAt: tx.postedAt,
        payee: tx.payee,
        memo: tx.memo,
        amountCents: tx.amountCents,
        matchingCategories: matches.map((m) => m.rule.category),
      });
    }
  }
  return multi;
}

export function formatCents(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  const remainder = abs % 100;
  return `${sign}$${dollars}.${String(remainder).padStart(2, "0")}`;
}

export function printMonthlyCategoryTable(rows: MonthlyCategoryRollupRow[]): void {
  console.log("month\tcategory\ttotal\tcount");
  for (const row of rows) {
    console.log(
      `${row.month}\t${row.categoryName ?? "(uncategorized)"}\t${formatCents(row.totalCents)}\t${row.transactionCount}`,
    );
  }
}

export function printCashflowSeries(rows: MonthlyCashflowRow[]): void {
  console.log("month\tincome\texpenses\tnet");
  for (const row of rows) {
    console.log(
      `${row.month}\t${formatCents(row.incomeCents)}\t${formatCents(row.expenseCents)}\t${formatCents(row.netCents)}`,
    );
  }
}

export function printUncategorized(rows: UncategorizedRow[]): void {
  console.log("account\tfitid\tposted\tpayee\tamount");
  for (const row of rows) {
    console.log(
      `${row.acctId}\t${row.fitid}\t${row.postedAt}\t${row.payee ?? ""}\t${formatCents(row.amountCents)}`,
    );
  }
}

export function printMultiHit(rows: MultiHitRow[]): void {
  console.log("account\tfitid\tposted\tpayee\tmatching_categories");
  for (const row of rows) {
    console.log(
      `${row.acctId}\t${row.fitid}\t${row.postedAt}\t${row.payee ?? ""}\t${row.matchingCategories.join("|")}`,
    );
  }
}
