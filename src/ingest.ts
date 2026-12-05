import fs from "node:fs";
import { globSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { categorizeTransactions } from "./categorize.js";
import { resolvePaths, type AntibudgetPaths } from "./config.js";
import {
  countTransactions,
  insertTransactionIgnore,
  listAccountBalanceSnapshots,
  loadStoredTransactionRows,
  openDatabase,
  runInTransaction,
  setAccountLedgerBalance,
  syncAccountLedgerBalanceFromSnapshots,
  transactionKeyString,
  upsertAccount,
  upsertAccountBalanceSnapshot,
  type AccountBalanceSnapshotDelta,
  type AntibudgetDb,
  type TransactionKey,
} from "./db.js";
import { recordIngestHistory } from "./history.js";
import { parseOfxFileStatements, type ParsedOfxStatement } from "./ofx.js";
import { loadRules, type RulesFile } from "./rules.js";

export interface IngestResult {
  filesProcessed: number;
  transactionsInserted: number;
  transactionsSkipped: number;
}

export interface IngestOptions {
  paths?: AntibudgetPaths;
  db?: AntibudgetDb;
  /** When set, ingest only this file or directory instead of inbox. */
  sourcePath?: string;
  /** When ingesting a directory, include OFX/QFX in subdirectories (default: false). */
  recursive?: boolean;
  /** When false, skip ledger undo history for this run (default: true). */
  recordHistory?: boolean;
}

const OFX_EXTENSIONS = new Set([".ofx", ".qfx"]);

/** Expands a leading `~` or `~/` to the user home directory. */
export function expandTilde(input: string): string {
  if (input === "~") {
    return os.homedir();
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

export function pathContainsGlob(raw: string): boolean {
  if (raw.includes("*") || raw.includes("?") || raw.includes("{")) {
    return true;
  }
  const open = raw.indexOf("[");
  if (open === -1) {
    return false;
  }
  return raw.indexOf("]", open + 1) !== -1;
}

type IngestSourceResolution =
  | { kind: "glob"; pattern: string }
  | { kind: "literal"; path: string };

function resolveIngestSource(raw: string): IngestSourceResolution {
  const expanded = expandTilde(raw);
  const resolved = path.resolve(expanded);
  if (pathContainsGlob(expanded) && !fs.existsSync(resolved)) {
    return { kind: "glob", pattern: expanded };
  }
  return { kind: "literal", path: resolved };
}

/** Resolves CLI ingest paths: tilde expansion, then absolute path (non-glob). */
export function resolveIngestUserPath(raw: string): string {
  const source = resolveIngestSource(raw);
  return source.kind === "glob" ? source.pattern : source.path;
}

function isOfxExtension(filePath: string): boolean {
  return OFX_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

/** True when the basename looks like an OFX/QFX export (upload validation). */
export function isOfxUploadFilename(filename: string): boolean {
  return isOfxExtension(path.basename(filename));
}

function isRegularOfxFile(filePath: string): boolean {
  if (!isOfxExtension(filePath)) {
    return false;
  }
  try {
    return fs.statSync(filePath).isFile();
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? (error as NodeJS.ErrnoException).code
        : undefined;
    if (code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

export function listOfxFiles(dir: string, options?: { recursive?: boolean }): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  if (options?.recursive) {
    return globSync("**/*", { cwd: dir })
      .map((rel) => path.join(dir, rel))
      .filter((filePath) => isRegularOfxFile(filePath))
      .sort();
  }
  return fs
    .readdirSync(dir)
    .map((name) => path.join(dir, name))
    .filter((filePath) => isRegularOfxFile(filePath))
    .sort();
}

function listOfxFilesFromGlobPattern(pattern: string): string[] {
  const expanded = expandTilde(pattern);
  const matches = path.isAbsolute(expanded)
    ? globSync(expanded)
    : globSync(expanded, { cwd: process.cwd() });
  const baseDir = path.isAbsolute(expanded) ? undefined : process.cwd();
  return matches
    .map((match) => (baseDir ? path.resolve(baseDir, match) : path.resolve(match)))
    .filter((filePath) => isRegularOfxFile(filePath))
    .sort();
}

export function ingestOfxPaths(options: IngestOptions = {}): IngestResult {
  const paths = options.paths ?? resolvePaths({ createDirs: true });
  const ownsDb = !options.db;
  const db = options.db ?? openDatabase(paths.dbPath);

  try {
    const files = resolveIngestFiles(paths, options.sourcePath, options.recursive);
    const rulesFile: RulesFile | undefined = fs.existsSync(paths.rulesPath)
      ? loadRules(paths)
      : undefined;
    let transactionsInserted = 0;
    let transactionsSkipped = 0;
    const recordHistory = options.recordHistory !== false;
    const accountBalancesBefore = recordHistory ? listAccountBalanceSnapshots(db) : null;
    const snapshotDeltas = new Map<string, AccountBalanceSnapshotDelta>();
    const insertedKeys: TransactionKey[] = [];
    let ingestError: unknown;
    let historyError: unknown;
    let historyFailed = false;
    let ingestCategoryChanges: import("./history.js").IngestCategoryChange[] = [];

    try {
      for (const filePath of files) {
        const statements = parseOfxFileStatements(filePath);
        const before = countTransactions(db);
        ingestParsedStatements(db, statements, insertedKeys, snapshotDeltas);
        const after = countTransactions(db);
        const inserted = after - before;
        transactionsInserted += inserted;
        const totalInFile = statements.reduce((sum, s) => sum + s.transactions.length, 0);
        transactionsSkipped += totalInFile - inserted;

        archiveFile(filePath, paths.archive);
      }

      if (files.length > 0 && rulesFile) {
        const categorized = categorizeTransactions({ paths, db, rules: rulesFile });
        ingestCategoryChanges = categorized.categoryChanges;
      }
    } catch (error) {
      ingestError = error;
    } finally {
      if (recordHistory && accountBalancesBefore) {
        try {
          const rows = loadStoredTransactionRows(db, insertedKeys);
          const accountBalancesAfter = listAccountBalanceSnapshots(db);
          const balanceSnapshotChanges = [...snapshotDeltas.values()];
          const excludeKeys = new Set(
            insertedKeys.map((key) => transactionKeyString(key.accountId, key.fitid)),
          );
          const categoryChanges = ingestCategoryChanges.filter(
            (change) => !excludeKeys.has(transactionKeyString(change.accountId, change.fitid)),
          );
          runInTransaction(db, () => {
            recordIngestHistory(
              db,
              rows,
              accountBalancesBefore,
              accountBalancesAfter,
              categoryChanges,
              balanceSnapshotChanges,
            );
          });
        } catch (error) {
          historyFailed = true;
          historyError = error;
          console.error(error);
        }
      }
    }

    if (ingestError) {
      throw ingestError;
    }
    if (historyFailed) {
      throw historyError;
    }

    return {
      filesProcessed: files.length,
      transactionsInserted,
      transactionsSkipped,
    };
  } finally {
    if (ownsDb) {
      db.close();
    }
  }
}

function resolveIngestFiles(
  paths: AntibudgetPaths,
  sourcePath?: string,
  recursive?: boolean,
): string[] {
  if (!sourcePath) {
    return listOfxFiles(paths.inbox);
  }
  const source = resolveIngestSource(sourcePath);
  if (source.kind === "glob") {
    return listOfxFilesFromGlobPattern(source.pattern);
  }
  const resolved = source.path;
  if (!fs.existsSync(resolved)) {
    throw new Error(`Ingest path not found: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (stat.isDirectory()) {
    return listOfxFiles(resolved, { recursive: recursive === true });
  }
  if (!isOfxExtension(resolved)) {
    throw new Error(
      `Ingest path is not an OFX/QFX file: ${resolved} (expected .ofx or .qfx)`,
    );
  }
  return [resolved];
}

function mergeSnapshotDelta(
  target: Map<string, AccountBalanceSnapshotDelta>,
  delta: AccountBalanceSnapshotDelta,
): void {
  const deltaKey = `${delta.acctId}\0${delta.asOf}`;
  const existing = target.get(deltaKey);
  if (existing) {
    existing.afterCents = delta.afterCents;
  } else {
    target.set(deltaKey, delta);
  }
}

function ingestParsedStatements(
  db: AntibudgetDb,
  statements: ParsedOfxStatement[],
  insertedKeys: TransactionKey[],
  snapshotDeltas: Map<string, AccountBalanceSnapshotDelta>,
): void {
  const fileInsertedKeys: TransactionKey[] = [];
  const fileDeltas = new Map<string, AccountBalanceSnapshotDelta>();
  runInTransaction(db, () => {
    for (const parsed of statements) {
      const account = upsertAccount(db, parsed.account.acctId, null);

      for (const tx of parsed.transactions) {
        const inserted = insertTransactionIgnore(db, {
          accountId: account.id,
          fitid: tx.fitid,
          amountCents: tx.amountCents,
          postedAt: tx.postedAt,
          payee: tx.payee,
          memo: tx.memo,
        });
        if (inserted) {
          fileInsertedKeys.push({ accountId: account.id, fitid: tx.fitid });
        }
      }

      if (parsed.account.ledgerBalanceCents !== null) {
        let asOf = parsed.account.ledgerBalanceAsOf;
        if (!asOf && parsed.transactions.length > 0) {
          let latestMs: number | null = null;
          for (const tx of parsed.transactions) {
            const ms = Date.parse(tx.postedAt);
            if (Number.isFinite(ms) && (latestMs === null || ms > latestMs)) {
              latestMs = ms;
            }
          }
          if (latestMs !== null) {
            asOf = new Date(latestMs).toISOString();
          }
        }
        if (asOf !== null) {
          const beforeCents = upsertAccountBalanceSnapshot(
            db,
            account.id,
            parsed.account.ledgerBalanceCents,
            asOf,
          );
          mergeSnapshotDelta(fileDeltas, {
            acctId: parsed.account.acctId,
            asOf,
            beforeCents,
            afterCents: parsed.account.ledgerBalanceCents,
          });
          syncAccountLedgerBalanceFromSnapshots(db, account.id);
        } else {
          // Only update ledger_balance_cents when no dated snapshot exists; avoid synthesizing wall-clock history.
          const hasSnapshot = syncAccountLedgerBalanceFromSnapshots(db, account.id);
          if (!hasSnapshot) {
            setAccountLedgerBalance(db, parsed.account.acctId, parsed.account.ledgerBalanceCents);
          }
        }
      }
    }
  });
  for (const key of fileInsertedKeys) {
    insertedKeys.push(key);
  }
  for (const delta of fileDeltas.values()) {
    mergeSnapshotDelta(snapshotDeltas, delta);
  }
}

function archiveFile(filePath: string, archiveDir: string): void {
  fs.mkdirSync(archiveDir, { recursive: true });
  const base = path.basename(filePath);
  const dest = uniqueArchivePath(archiveDir, base);
  try {
    fs.renameSync(filePath, dest);
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? (error as NodeJS.ErrnoException).code
        : undefined;
    if (code !== "EXDEV") {
      throw error;
    }
    fs.copyFileSync(filePath, dest);
    fs.unlinkSync(filePath);
  }
}

function uniqueArchivePath(archiveDir: string, baseName: string): string {
  const ext = path.extname(baseName);
  const stem = path.basename(baseName, ext);
  let candidate = path.join(archiveDir, baseName);
  let n = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(archiveDir, `${stem}-${n}${ext}`);
    n += 1;
  }
  return candidate;
}
