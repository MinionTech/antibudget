import type { IncomingMessage } from "node:http";

import { categorizeTransactions } from "./categorize.js";
import type { AntibudgetPaths } from "./config.js";
import { resolvePaths } from "./config.js";
import {
  countTransactions,
  listAccountBalances,
  listCategories,
  openDatabase,
  runInTransaction,
  setAccountName,
} from "./db.js";
import { handleIngestUpload } from "./upload.js";
import type { AntibudgetDb } from "./db.js";
import { assertSafeMutationRequest } from "./http-guard.js";
import {
  getHistoryStatus,
  recordIngestHistory,
  redoLedgerMutation,
  undoLedgerMutation,
} from "./history.js";
import { appendPayeeRule } from "./rules.js";
import {
  setManualTransactionCategoryInDb,
  setManualTransactionTransferInDb,
} from "./manual.js";
import {
  categoryBreakdown,
  incomeExpenseCategoryMatrix,
  InvalidDateRangeError,
  listCategoryTransactions,
  listFilteredTransactions,
  listUncategorizedTransactions,
  monthlyCategoryRollup,
  monthlyIncomeExpenseSeries,
  monthlyNetWorthSeries,
  type DateRangeFilter,
  type TransactionListFilter,
} from "./reports.js";

const MAX_JSON_BODY_BYTES = 65_536;

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export interface ApiContext {
  paths: AntibudgetPaths;
}

export function createApiContext(options?: { home?: string }): ApiContext {
  return { paths: resolvePaths({ home: options?.home, createDirs: false }) };
}

export async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const contentLength = req.headers["content-length"];
  if (contentLength) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > MAX_JSON_BODY_BYTES) {
      throw new ApiError(413, "Request body too large");
    }
  }

  const chunks: Buffer[] = [];
  let total = 0;
  let rejected: ApiError | undefined;

  await new Promise<void>((resolve, reject) => {
    const finish = (): void => {
      resolve();
    };
    req.on("data", (chunk: Buffer | string) => {
      if (rejected) {
        return;
      }
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > MAX_JSON_BODY_BYTES) {
        rejected = new ApiError(413, "Request body too large");
        req.removeAllListeners("data");
        req.on("data", () => {});
        req.resume();
        finish();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", finish);
    req.on("error", (err) => reject(err));
  });

  if (rejected) {
    throw rejected;
  }

  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    throw new ApiError(400, "Request body required");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError(400, "Invalid JSON body");
  }
  return parsed as T;
}

function withDb<T>(ctx: ApiContext, fn: (db: AntibudgetDb) => T): T {
  const db = openDatabase(ctx.paths.dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function handleGetCategories(ctx: ApiContext): unknown {
  return withDb(ctx, (db) => ({ categories: listCategories(db) }));
}

export function handleGetLedgerMeta(ctx: ApiContext): unknown {
  return withDb(ctx, (db) => ({ transactionCount: countTransactions(db) }));
}

export function handleGetAccounts(ctx: ApiContext): unknown {
  return withDb(ctx, (db) => ({ accounts: listAccountBalances(db) }));
}

export function handleGetUncategorized(
  ctx: ApiContext,
  query: URLSearchParams,
): unknown {
  const payee = query.get("payee") ?? undefined;
  return withDb(ctx, (db) => ({
    transactions: listUncategorizedTransactions(db, payee),
  }));
}

export function handleGetTransactions(
  ctx: ApiContext,
  query: URLSearchParams,
): unknown {
  const q = query.get("q")?.trim() || undefined;
  const acctId = query.get("account")?.trim() || undefined;
  let month: string | undefined;
  if (query.has("month")) {
    const rawMonth = query.get("month")?.trim() ?? "";
    if (!rawMonth) {
      throw new ApiError(400, "month must be YYYY-MM");
    }
    month = rawMonth;
  }
  const category = query.get("category")?.trim() || undefined;

  let uncategorized: boolean | undefined;
  if (query.has("uncategorized")) {
    const rawUncat = query.get("uncategorized")?.trim().toLowerCase() ?? "";
    if (rawUncat === "1" || rawUncat === "true") {
      uncategorized = true;
    } else if (rawUncat === "0" || rawUncat === "false") {
      uncategorized = false;
    } else {
      throw new ApiError(400, "uncategorized must be 1, 0, true, or false");
    }
  }

  let transfer: TransactionListFilter["transfer"];
  if (query.has("transfer")) {
    const rawTransfer = query.get("transfer")?.trim().toLowerCase() ?? "";
    if (rawTransfer !== "all" && rawTransfer !== "only" && rawTransfer !== "exclude") {
      throw new ApiError(400, "transfer must be all, only, or exclude");
    }
    transfer = rawTransfer;
  }

  return withDb(ctx, (db) => {
    try {
      return {
        transactions: listFilteredTransactions(db, {
          q,
          acctId,
          month,
          category,
          uncategorized,
          transfer,
        }),
      };
    } catch (err) {
      if (err instanceof InvalidDateRangeError) {
        throw new ApiError(400, err.message);
      }
      throw err;
    }
  });
}

export interface SetCategoryBody {
  acctId: string;
  fitid: string;
  categoryName: string;
}

function parseSetCategoryBody(body: unknown): SetCategoryBody {
  if (typeof body !== "object" || body === null) {
    throw new ApiError(400, "JSON object body required");
  }
  const record = body as Record<string, unknown>;
  if (typeof record.acctId !== "string" || typeof record.fitid !== "string") {
    throw new ApiError(400, "acctId and fitid must be strings");
  }
  if (typeof record.categoryName !== "string") {
    throw new ApiError(400, "categoryName must be a string");
  }
  const acctId = record.acctId.trim();
  const fitid = record.fitid.trim();
  const categoryName = record.categoryName.trim();
  if (!acctId || !fitid || !categoryName) {
    throw new ApiError(400, "acctId, fitid, and categoryName are required");
  }
  return { acctId, fitid, categoryName };
}

export function handleSetTransactionCategory(
  ctx: ApiContext,
  body: SetCategoryBody,
): unknown {
  return withDb(ctx, (db) => {
    try {
      setManualTransactionCategoryInDb(db, body);
    } catch (err) {
      if (err instanceof Error) {
        if (err.message.startsWith("Unknown account:")) {
          throw new ApiError(404, err.message);
        }
        if (err.message.startsWith("Transaction not found:")) {
          throw new ApiError(404, err.message);
        }
      }
      throw err;
    }
    return {
      updated: true,
      acctId: body.acctId,
      fitid: body.fitid,
      categoryName: body.categoryName,
    };
  });
}

export interface SetTransferBody {
  acctId: string;
  fitid: string;
  isTransfer: boolean;
}

function parseSetTransferBody(body: unknown): SetTransferBody {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiError(400, "JSON object body required");
  }
  const record = body as Record<string, unknown>;
  if (typeof record.acctId !== "string" || typeof record.fitid !== "string") {
    throw new ApiError(400, "acctId and fitid must be strings");
  }
  if (typeof record.isTransfer !== "boolean") {
    throw new ApiError(400, "isTransfer must be a boolean");
  }
  const acctId = record.acctId.trim();
  const fitid = record.fitid.trim();
  if (!acctId || !fitid) {
    throw new ApiError(400, "acctId and fitid are required");
  }
  return { acctId, fitid, isTransfer: record.isTransfer };
}

export function handleSetTransactionTransfer(
  ctx: ApiContext,
  body: SetTransferBody,
): unknown {
  return withDb(ctx, (db) => {
    try {
      setManualTransactionTransferInDb(db, body);
    } catch (err) {
      if (err instanceof Error) {
        if (err.message.startsWith("Unknown account:")) {
          throw new ApiError(404, err.message);
        }
        if (err.message.startsWith("Transaction not found:")) {
          throw new ApiError(404, err.message);
        }
      }
      throw err;
    }
    return {
      updated: true,
      acctId: body.acctId,
      fitid: body.fitid,
      isTransfer: body.isTransfer,
    };
  });
}

export function handleGetHistoryStatus(ctx: ApiContext): unknown {
  return withDb(ctx, (db) => getHistoryStatus(db));
}

export function handleUndo(ctx: ApiContext): unknown {
  return withDb(ctx, (db) => undoLedgerMutation(db));
}

export function handleRedo(ctx: ApiContext): unknown {
  return withDb(ctx, (db) => redoLedgerMutation(db));
}

export function handleGetMonthlyReport(
  ctx: ApiContext,
  query: URLSearchParams,
): unknown {
  const month = query.get("month") ?? undefined;
  return withDb(ctx, (db) => ({
    month: month ?? null,
    rows: monthlyCategoryRollup(db, month ?? undefined),
  }));
}

function parseDateRangeQuery(query: URLSearchParams): DateRangeFilter {
  const month = query.get("month")?.trim() || undefined;
  const from = query.get("from")?.trim() || undefined;
  const to = query.get("to")?.trim() || undefined;
  if (month && (from || to)) {
    throw new ApiError(400, "Use either month or from/to, not both");
  }
  if (month) {
    return { from: month, to: month };
  }
  return {
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  };
}

export function handleGetCategoryBreakdown(
  ctx: ApiContext,
  query: URLSearchParams,
): unknown {
  const range = parseDateRangeQuery(query);
  return withDb(ctx, (db) => {
    try {
      return categoryBreakdown(db, range);
    } catch (err) {
      if (err instanceof InvalidDateRangeError) {
        throw new ApiError(400, err.message);
      }
      throw err;
    }
  });
}

export function handleGetCategoryTransactions(
  ctx: ApiContext,
  query: URLSearchParams,
): unknown {
  const category = query.get("category")?.trim() || undefined;
  const uncategorizedParam = query.get("uncategorized")?.trim();
  const uncategorized =
    uncategorizedParam === "1" || uncategorizedParam === "true";

  if ((category && uncategorized) || (!category && !uncategorized)) {
    throw new ApiError(400, "Specify either category or uncategorized=1");
  }

  const range = parseDateRangeQuery(query);
  const categoryName = uncategorized ? null : category!;
  return withDb(ctx, (db) => {
    try {
      const transactions = listCategoryTransactions(db, {
        categoryName,
        ...range,
      });
      return {
        categoryName,
        from: range.from ?? null,
        to: range.to ?? null,
        transactions,
      };
    } catch (err) {
      if (err instanceof InvalidDateRangeError) {
        throw new ApiError(400, err.message);
      }
      throw err;
    }
  });
}

export function handleGetCashflowReport(ctx: ApiContext): unknown {
  return withDb(ctx, (db) => ({
    rows: monthlyIncomeExpenseSeries(db),
  }));
}

export function handleGetIncomeExpenseMatrix(
  ctx: ApiContext,
  query: URLSearchParams,
): unknown {
  const hasMonthsParam = query.has("months");
  const rawMonths = query.get("months")?.trim() ?? "";
  let months: number | undefined;
  if (hasMonthsParam) {
    if (!rawMonths) {
      throw new ApiError(400, "months must be a positive integer or all");
    }
    if (rawMonths.toLowerCase() !== "all") {
      if (!/^\d+$/.test(rawMonths)) {
        throw new ApiError(400, "months must be a positive integer or all");
      }
      months = Number.parseInt(rawMonths, 10);
    }
  }
  return withDb(ctx, (db) => {
    try {
      return incomeExpenseCategoryMatrix(db, { months });
    } catch (err) {
      if (err instanceof InvalidDateRangeError) {
        throw new ApiError(400, err.message);
      }
      throw err;
    }
  });
}

export function handleGetNetWorth(ctx: ApiContext): unknown {
  return withDb(ctx, (db) => {
    const accounts = listAccountBalances(db);
    const withBalance = accounts.filter((a) => a.ledgerBalanceCents !== null);
    const totalCents = withBalance.reduce(
      (sum, a) => sum + (a.ledgerBalanceCents ?? 0),
      0,
    );
    return {
      totalCents: withBalance.length > 0 ? totalCents : null,
      accounts,
      history: monthlyNetWorthSeries(db),
      ageOfMoney: {
        available: false,
        reason:
          "Age of Money needs a rolling inflow/outflow model; deferred until balance history is richer.",
      },
    };
  });
}

function parseSetAccountNameBody(raw: unknown): { acctId: string; name: string | null } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "Request body must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  const acctId = typeof obj.acctId === "string" ? obj.acctId.trim() : "";
  if (!acctId) {
    throw new ApiError(400, "acctId must be a non-empty string");
  }
  if (obj.name !== null && typeof obj.name !== "string") {
    throw new ApiError(400, "name must be a string or null");
  }
  const trimmedName = obj.name === null ? null : obj.name.trim() || null;
  if (trimmedName !== null && trimmedName.length > 100) {
    throw new ApiError(400, "name must be 100 characters or fewer");
  }
  return { acctId, name: trimmedName };
}

export function handleSetAccountName(
  ctx: ApiContext,
  body: { acctId: string; name: string | null },
): unknown {
  return withDb(ctx, (db) => {
    const updated = setAccountName(db, body.acctId, body.name);
    if (!updated) {
      throw new ApiError(404, `Account not found: ${body.acctId}`);
    }
    return { ok: true, acctId: body.acctId, name: body.name };
  });
}

export function handleCategorize(ctx: ApiContext): unknown {
  return withDb(ctx, (db) => {
    let result: ReturnType<typeof categorizeTransactions>;
    try {
      result = categorizeTransactions({ paths: ctx.paths, db });
    } catch (err) {
      throw new ApiError(400, err instanceof Error ? err.message : String(err));
    }
    if (result.categoryChanges.length > 0) {
      runInTransaction(db, () => {
        recordIngestHistory(db, [], [], [], result.categoryChanges, []);
      });
    }
    return {
      ok: true,
      rulesLoaded: result.rulesLoaded,
      transactionsConsidered: result.transactionsConsidered,
      transactionsUpdated: result.transactionsUpdated,
    };
  });
}

function parseSaveRuleBody(raw: unknown): {
  category: string;
  payeeContains: string;
  markTransfer?: boolean;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "Request body must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  const category = typeof obj.category === "string" ? obj.category.trim() : "";
  if (!category) {
    throw new ApiError(400, "category must be a non-empty string");
  }
  const payeeContains = typeof obj.payeeContains === "string" ? obj.payeeContains.trim() : "";
  if (!payeeContains) {
    throw new ApiError(400, "payeeContains must be a non-empty string");
  }
  if (obj.markTransfer !== undefined && typeof obj.markTransfer !== "boolean") {
    throw new ApiError(400, "markTransfer must be a boolean");
  }
  return {
    category,
    payeeContains,
    ...(obj.markTransfer === true ? { markTransfer: true } : {}),
  };
}

export function handleSaveRule(
  ctx: ApiContext,
  body: { category: string; payeeContains: string; markTransfer?: boolean },
): unknown {
  try {
    const result = appendPayeeRule(ctx.paths.rulesPath, body);
    return { ok: true, ...result };
  } catch (err) {
    throw new ApiError(400, err instanceof Error ? err.message : String(err));
  }
}

export function handleApiRequest(
  ctx: ApiContext,
  method: string,
  pathname: string,
  query: URLSearchParams,
  req: IncomingMessage,
): Promise<{ status: number; body: unknown }> {
  const route = async (): Promise<{ status: number; body: unknown }> => {
    if (method === "GET" && pathname === "/api/categories") {
      return { status: 200, body: handleGetCategories(ctx) };
    }
    if (method === "GET" && pathname === "/api/accounts") {
      return { status: 200, body: handleGetAccounts(ctx) };
    }
    if (method === "GET" && pathname === "/api/ledger/meta") {
      return { status: 200, body: handleGetLedgerMeta(ctx) };
    }
    if (method === "POST" && pathname === "/api/ingest/upload") {
      assertSafeMutationRequest(req);
      const body = await handleIngestUpload(ctx.paths, req);
      return { status: 200, body };
    }
    if (method === "GET" && pathname === "/api/transactions") {
      return { status: 200, body: handleGetTransactions(ctx, query) };
    }
    if (method === "GET" && pathname === "/api/transactions/uncategorized") {
      return { status: 200, body: handleGetUncategorized(ctx, query) };
    }
    if (method === "GET" && pathname === "/api/reports/monthly") {
      return { status: 200, body: handleGetMonthlyReport(ctx, query) };
    }
    if (method === "GET" && pathname === "/api/reports/breakdown") {
      return { status: 200, body: handleGetCategoryBreakdown(ctx, query) };
    }
    if (method === "GET" && pathname === "/api/reports/breakdown/transactions") {
      return { status: 200, body: handleGetCategoryTransactions(ctx, query) };
    }
    if (method === "GET" && pathname === "/api/reports/cashflow") {
      return { status: 200, body: handleGetCashflowReport(ctx) };
    }
    if (method === "GET" && pathname === "/api/reports/income-expense") {
      return { status: 200, body: handleGetIncomeExpenseMatrix(ctx, query) };
    }
    if (method === "GET" && pathname === "/api/reports/net-worth") {
      return { status: 200, body: handleGetNetWorth(ctx) };
    }
    if (method === "PUT" && pathname === "/api/accounts/name") {
      assertSafeMutationRequest(req);
      const raw = await readJsonBody<unknown>(req);
      const body = parseSetAccountNameBody(raw);
      return { status: 200, body: handleSetAccountName(ctx, body) };
    }
    if (method === "PUT" && pathname === "/api/transactions/category") {
      assertSafeMutationRequest(req);
      const raw = await readJsonBody<unknown>(req);
      const body = parseSetCategoryBody(raw);
      return { status: 200, body: handleSetTransactionCategory(ctx, body) };
    }
    if (method === "PUT" && pathname === "/api/transactions/transfer") {
      assertSafeMutationRequest(req);
      const raw = await readJsonBody<unknown>(req);
      const body = parseSetTransferBody(raw);
      return { status: 200, body: handleSetTransactionTransfer(ctx, body) };
    }
    if (method === "POST" && pathname === "/api/categorize") {
      assertSafeMutationRequest(req);
      return { status: 200, body: handleCategorize(ctx) };
    }
    if (method === "POST" && pathname === "/api/rules") {
      assertSafeMutationRequest(req);
      const raw = await readJsonBody<unknown>(req);
      const body = parseSaveRuleBody(raw);
      return { status: 200, body: handleSaveRule(ctx, body) };
    }
    if (method === "GET" && pathname === "/api/history/status") {
      return { status: 200, body: handleGetHistoryStatus(ctx) };
    }
    if (method === "POST" && pathname === "/api/history/undo") {
      assertSafeMutationRequest(req);
      return { status: 200, body: handleUndo(ctx) };
    }
    if (method === "POST" && pathname === "/api/history/redo") {
      assertSafeMutationRequest(req);
      return { status: 200, body: handleRedo(ctx) };
    }
    return { status: 404, body: { error: "Not found" } };
  };

  return route().catch((err: unknown) => {
    if (err instanceof ApiError) {
      return { status: err.status, body: { error: err.message } };
    }
    console.error(err);
    return { status: 500, body: { error: "Internal server error" } };
  });
}
