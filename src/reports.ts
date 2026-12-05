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

export interface MonthlyCashflowRow {
  month: string;
  incomeCents: number;
  expenseCents: number;
  netCents: number;
}

export interface UncategorizedRow {
  acctId: string;
  fitid: string;
  postedAt: string;
  payee: string | null;
  memo: string | null;
  amountCents: number;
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
