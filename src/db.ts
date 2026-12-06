import { DatabaseSync } from "node:sqlite";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  acct_id TEXT NOT NULL UNIQUE,
  name TEXT,
  ledger_balance_cents INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS transactions (
  account_id INTEGER NOT NULL,
  fitid TEXT NOT NULL,
  fitid_hash TEXT,
  amount_cents INTEGER NOT NULL,
  posted_at TEXT NOT NULL,
  payee TEXT,
  memo TEXT,
  category_id INTEGER,
  is_manual_override INTEGER NOT NULL DEFAULT 0 CHECK (is_manual_override IN (0, 1)),
  is_transfer INTEGER NOT NULL DEFAULT 0 CHECK (is_transfer IN (0, 1)),
  is_transfer_manual INTEGER NOT NULL DEFAULT 0 CHECK (is_transfer_manual IN (0, 1)),
  imported_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (account_id, fitid),
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE,
  FOREIGN KEY (category_id) REFERENCES categories(id)
);

CREATE INDEX IF NOT EXISTS idx_transactions_posted_at ON transactions (posted_at);

CREATE TABLE IF NOT EXISTS ledger_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('category', 'ingest')),
  payload TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger_history_cursor (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  cursor_id INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS account_balance_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  balance_cents INTEGER NOT NULL,
  as_of TEXT NOT NULL,
  UNIQUE(account_id, as_of),
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_balance_snapshots_as_of ON account_balance_snapshots (as_of);

INSERT OR IGNORE INTO ledger_history_cursor (singleton, cursor_id) VALUES (1, 0);
`;

export type AntibudgetDb = DatabaseSync;

export function openDatabase(dbPath: string): AntibudgetDb {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = DELETE;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA_SQL);
  const cols = db.prepare("PRAGMA table_info(transactions)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "is_transfer_manual")) {
    db.exec(
      "ALTER TABLE transactions ADD COLUMN is_transfer_manual INTEGER NOT NULL DEFAULT 0 CHECK (is_transfer_manual IN (0, 1));",
    );
  }
  return db;
}

export interface AccountRow {
  id: number;
  acct_id: string;
}

export function upsertAccount(
  db: AntibudgetDb,
  acctId: string,
  ledgerBalanceCents: number | null,
): AccountRow {
  const find = db.prepare("SELECT id, acct_id FROM accounts WHERE acct_id = ?");
  const existing = find.get(acctId) as unknown as AccountRow | undefined;
  if (existing) {
    if (ledgerBalanceCents !== null) {
      db.prepare("UPDATE accounts SET ledger_balance_cents = ? WHERE id = ?").run(
        ledgerBalanceCents,
        existing.id,
      );
    }
    return existing;
  }

  const insert = db.prepare(
    "INSERT INTO accounts (acct_id, ledger_balance_cents) VALUES (?, ?)",
  );
  insert.run(acctId, ledgerBalanceCents);
  const row = find.get(acctId) as unknown as AccountRow;
  return row;
}

export interface InsertTransactionInput {
  accountId: number;
  fitid: string;
  amountCents: number;
  postedAt: string;
  payee: string | null;
  memo: string | null;
}

/** Insert one transaction; returns true if a new row was inserted. */
export function insertTransactionIgnore(
  db: AntibudgetDb,
  tx: InsertTransactionInput,
): boolean {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO transactions (
      account_id, fitid, fitid_hash, amount_cents, posted_at, payee, memo
    ) VALUES (?, ?, NULL, ?, ?, ?, ?)
  `);
  const result = stmt.run(
    tx.accountId,
    tx.fitid,
    tx.amountCents,
    tx.postedAt,
    tx.payee,
    tx.memo,
  );
  return result.changes > 0;
}

export function countTransactions(db: AntibudgetDb): number {
  const row = db.prepare("SELECT COUNT(*) AS c FROM transactions").get() as unknown as {
    c: number;
  };
  return row.c;
}

export function getAccountByAcctId(db: AntibudgetDb, acctId: string): AccountRow | undefined {
  return db.prepare("SELECT id, acct_id FROM accounts WHERE acct_id = ?").get(acctId) as unknown as
    | AccountRow
    | undefined;
}

export interface CategoryRow {
  id: number;
  name: string;
}

export function listCategories(db: AntibudgetDb): CategoryRow[] {
  return db
    .prepare("SELECT id, name FROM categories ORDER BY name COLLATE NOCASE")
    .all() as unknown as CategoryRow[];
}

export interface AccountBalanceRow {
  acctId: string;
  name: string | null;
  ledgerBalanceCents: number | null;
  balanceAsOf: string | null;
}

export function listAccountBalances(db: AntibudgetDb): AccountBalanceRow[] {
  const rows = db
    .prepare(
      `
    SELECT
      a.acct_id AS acctId,
      a.name,
      a.ledger_balance_cents AS ledgerBalanceCents,
      (
        SELECT s.as_of
        FROM account_balance_snapshots s
        WHERE s.account_id = a.id
        ORDER BY s.as_of DESC, s.id DESC
        LIMIT 1
      ) AS balanceAsOf
    FROM accounts a
    ORDER BY a.acct_id
  `,
    )
    .all() as unknown as AccountBalanceRow[];
  return rows.map((r) => ({ ...r }));
}

export interface AccountBalanceHistoryEntry {
  acctId: string;
  balanceCents: number;
  asOf: string;
}

export interface AccountBalanceSnapshotDelta {
  acctId: string;
  asOf: string;
  beforeCents: number | null;
  afterCents: number | null;
}

export function upsertAccountBalanceSnapshot(
  db: AntibudgetDb,
  accountId: number,
  balanceCents: number,
  asOf: string,
): number | null {
  const existing = db
    .prepare(
      "SELECT balance_cents AS balanceCents FROM account_balance_snapshots WHERE account_id = ? AND as_of = ?",
    )
    .get(accountId, asOf) as unknown as { balanceCents: number } | undefined;
  db.prepare(
    `
    INSERT INTO account_balance_snapshots (account_id, balance_cents, as_of)
    VALUES (?, ?, ?)
    ON CONFLICT(account_id, as_of) DO UPDATE SET balance_cents = excluded.balance_cents
  `,
  ).run(accountId, balanceCents, asOf);
  return existing?.balanceCents ?? null;
}

/** Sync accounts.ledger_balance_cents to the latest stored snapshot for the account; returns true if a snapshot existed. */
export function syncAccountLedgerBalanceFromSnapshots(
  db: AntibudgetDb,
  accountId: number,
): boolean {
  const latest = db
    .prepare(
      `
    SELECT balance_cents AS balanceCents
    FROM account_balance_snapshots
    WHERE account_id = ?
    ORDER BY as_of DESC, id DESC
    LIMIT 1
  `,
    )
    .get(accountId) as unknown as { balanceCents: number } | undefined;
  if (!latest) {
    return false;
  }
  db.prepare("UPDATE accounts SET ledger_balance_cents = ? WHERE id = ?").run(
    latest.balanceCents,
    accountId,
  );
  return true;
}

export function applyAccountBalanceSnapshotDeltas(
  db: AntibudgetDb,
  deltas: AccountBalanceSnapshotDelta[],
  direction: "backward" | "forward",
): void {
  const findAcct = db.prepare("SELECT id FROM accounts WHERE acct_id = ?");
  const delStmt = db.prepare(
    "DELETE FROM account_balance_snapshots WHERE account_id = ? AND as_of = ?",
  );
  const upsertStmt = db.prepare(
    `
    INSERT INTO account_balance_snapshots (account_id, balance_cents, as_of)
    VALUES (?, ?, ?)
    ON CONFLICT(account_id, as_of) DO UPDATE SET balance_cents = excluded.balance_cents
  `,
  );
  const items = direction === "backward" ? [...deltas].reverse() : deltas;
  for (const delta of items) {
    const acct = findAcct.get(delta.acctId) as unknown as { id: number } | undefined;
    if (!acct) {
      continue;
    }
    const target = direction === "backward" ? delta.beforeCents : delta.afterCents;
    if (target === null) {
      delStmt.run(acct.id, delta.asOf);
    } else {
      upsertStmt.run(acct.id, target, delta.asOf);
    }
  }
}

export function listAccountBalanceHistory(db: AntibudgetDb): AccountBalanceHistoryEntry[] {
  const rows = db
    .prepare(
      `
    SELECT a.acct_id AS acctId, s.balance_cents AS balanceCents, s.as_of AS asOf
    FROM account_balance_snapshots s
    JOIN accounts a ON a.id = s.account_id
    ORDER BY s.as_of ASC, s.id ASC
  `,
    )
    .all() as unknown as AccountBalanceHistoryEntry[];
  return rows.map((r) => ({ ...r }));
}

export function replaceAccountBalanceHistory(
  db: AntibudgetDb,
  entries: AccountBalanceHistoryEntry[],
): void {
  db.prepare("DELETE FROM account_balance_snapshots").run();
  const findAcct = db.prepare("SELECT id FROM accounts WHERE acct_id = ?");
  const insert = db.prepare(
    "INSERT INTO account_balance_snapshots (account_id, balance_cents, as_of) VALUES (?, ?, ?)",
  );
  for (const entry of entries) {
    const acct = findAcct.get(entry.acctId) as unknown as { id: number } | undefined;
    if (acct) {
      insert.run(acct.id, entry.balanceCents, entry.asOf);
    }
  }
}

export function setAccountName(
  db: AntibudgetDb,
  acctId: string,
  name: string | null,
): boolean {
  const normalized = name?.trim() || null;
  const result = db
    .prepare("UPDATE accounts SET name = ? WHERE acct_id = ?")
    .run(normalized, acctId);
  return result.changes > 0;
}

export interface AccountBalanceSnapshot {
  acctId: string;
  ledgerBalanceCents: number | null;
}

export function listAccountBalanceSnapshots(db: AntibudgetDb): AccountBalanceSnapshot[] {
  return listAccountBalances(db).map((row) => ({
    acctId: row.acctId,
    ledgerBalanceCents: row.ledgerBalanceCents,
  }));
}

export function setAccountLedgerBalance(
  db: AntibudgetDb,
  acctId: string,
  ledgerBalanceCents: number | null,
): void {
  db.prepare("UPDATE accounts SET ledger_balance_cents = ? WHERE acct_id = ?").run(
    ledgerBalanceCents,
    acctId,
  );
}

export function getOrCreateCategory(db: AntibudgetDb, name: string): number {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error("Category name must not be empty");
  }
  const find = db.prepare("SELECT id FROM categories WHERE name = ?");
  const existing = find.get(trimmed) as unknown as { id: number } | undefined;
  if (existing) {
    return existing.id;
  }
  db.prepare("INSERT INTO categories (name) VALUES (?)").run(trimmed);
  return (find.get(trimmed) as unknown as { id: number }).id;
}

export interface TransactionRow {
  accountId: number;
  acctId: string;
  fitid: string;
  amountCents: number;
  postedAt: string;
  payee: string | null;
  memo: string | null;
  categoryId: number | null;
  categoryName: string | null;
  isManualOverride: boolean;
  isTransfer: boolean;
  isTransferManual: boolean;
}

export function listAllTransactions(db: AntibudgetDb): TransactionRow[] {
  const rows = db
    .prepare(
      `
    SELECT
      t.account_id AS accountId,
      a.acct_id AS acctId,
      t.fitid AS fitid,
      t.amount_cents AS amountCents,
      t.posted_at AS postedAt,
      t.payee AS payee,
      t.memo AS memo,
      t.category_id AS categoryId,
      c.name AS categoryName,
      t.is_manual_override AS isManualOverride,
      t.is_transfer AS isTransfer,
      t.is_transfer_manual AS isTransferManual
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    LEFT JOIN categories c ON c.id = t.category_id
    ORDER BY t.posted_at, t.fitid
  `,
    )
    .all() as unknown as Array<
    Omit<TransactionRow, "isManualOverride" | "isTransfer" | "isTransferManual"> & {
      isManualOverride: number;
      isTransfer: number;
      isTransferManual: number;
    }
  >;

  return rows.map((row) => ({
    ...row,
    isManualOverride: row.isManualOverride === 1,
    isTransfer: row.isTransfer === 1,
    isTransferManual: row.isTransferManual === 1,
  }));
}

export function setTransactionCategoryManual(
  db: AntibudgetDb,
  accountId: number,
  fitid: string,
  categoryId: number,
): boolean {
  const result = db
    .prepare(
      `
    UPDATE transactions
    SET category_id = ?, is_manual_override = 1
    WHERE account_id = ? AND fitid = ?
  `,
    )
    .run(categoryId, accountId, fitid);
  return result.changes > 0;
}

export function setTransactionTransfer(
  db: AntibudgetDb,
  accountId: number,
  fitid: string,
  isTransfer: boolean,
): boolean {
  const result = db
    .prepare(
      `
    UPDATE transactions
    SET is_transfer = ?, is_transfer_manual = 1
    WHERE account_id = ? AND fitid = ?
  `,
    )
    .run(isTransfer ? 1 : 0, accountId, fitid);
  return result.changes > 0;
}

export interface InsertTransactionHistoryInput extends InsertTransactionInput {
  categoryId: number | null;
  isManualOverride: boolean;
  isTransfer: boolean;
  isTransferManual?: boolean;
}

/** Re-insert a transaction with classification (ingest redo). */
export function insertTransactionFromHistory(
  db: AntibudgetDb,
  tx: InsertTransactionHistoryInput,
): boolean {
  const categoryId = tx.categoryId ?? null;
  const isManualOverride = tx.isManualOverride === true;
  const isTransfer = tx.isTransfer === true;
  const isTransferManual = tx.isTransferManual === true;
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO transactions (
      account_id, fitid, fitid_hash, amount_cents, posted_at, payee, memo,
      category_id, is_manual_override, is_transfer, is_transfer_manual
    ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const result = stmt.run(
    tx.accountId,
    tx.fitid,
    tx.amountCents,
    tx.postedAt,
    tx.payee,
    tx.memo,
    categoryId,
    isManualOverride ? 1 : 0,
    isTransfer ? 1 : 0,
    isTransferManual ? 1 : 0,
  );
  return result.changes > 0;
}

export interface TransactionClassification {
  categoryId: number | null;
  isManualOverride: boolean;
  isTransfer: boolean;
  isTransferManual?: boolean;
}

export function getTransactionClassification(
  db: AntibudgetDb,
  accountId: number,
  fitid: string,
): TransactionClassification | undefined {
  const row = db
    .prepare(
      `
    SELECT
      category_id AS categoryId,
      is_manual_override AS isManualOverride,
      is_transfer AS isTransfer,
      is_transfer_manual AS isTransferManual
    FROM transactions
    WHERE account_id = ? AND fitid = ?
  `,
    )
    .get(accountId, fitid) as unknown as
    | {
        categoryId: number | null;
        isManualOverride: number;
        isTransfer: number;
        isTransferManual: number;
      }
    | undefined;
  if (!row) {
    return undefined;
  }
  return {
    categoryId: row.categoryId,
    isManualOverride: row.isManualOverride === 1,
    isTransfer: row.isTransfer === 1,
    isTransferManual: row.isTransferManual === 1,
  };
}

export function restoreTransactionClassification(
  db: AntibudgetDb,
  accountId: number,
  fitid: string,
  state: TransactionClassification,
): boolean {
  const result = db
    .prepare(
      `
    UPDATE transactions
    SET
      category_id = ?,
      is_manual_override = ?,
      is_transfer = ?,
      is_transfer_manual = ?
    WHERE account_id = ? AND fitid = ?
  `,
    )
    .run(
      state.categoryId,
      state.isManualOverride ? 1 : 0,
      state.isTransfer ? 1 : 0,
      state.isTransferManual ? 1 : 0,
      accountId,
      fitid,
    );
  return result.changes > 0;
}

export interface TransactionKey {
  accountId: number;
  fitid: string;
}

export function deleteTransactionsByKeys(db: AntibudgetDb, keys: TransactionKey[]): number {
  const stmt = db.prepare("DELETE FROM transactions WHERE account_id = ? AND fitid = ?");
  let deleted = 0;
  for (const key of keys) {
    const result = stmt.run(key.accountId, key.fitid);
    deleted += Number(result.changes);
  }
  return deleted;
}

export interface StoredTransactionRow extends InsertTransactionHistoryInput {
  accountId: number;
}

export function loadStoredTransactionRows(
  db: AntibudgetDb,
  keys: TransactionKey[],
): StoredTransactionRow[] {
  if (keys.length === 0) {
    return [];
  }
  const stmt = db.prepare(`
    SELECT
      account_id AS accountId,
      fitid,
      amount_cents AS amountCents,
      posted_at AS postedAt,
      payee,
      memo,
      category_id AS categoryId,
      is_manual_override AS isManualOverride,
      is_transfer AS isTransfer,
      is_transfer_manual AS isTransferManual
    FROM transactions
    WHERE account_id = ? AND fitid = ?
  `);
  const rows: StoredTransactionRow[] = [];
  for (const key of keys) {
    const row = stmt.get(key.accountId, key.fitid) as unknown as
      | (Omit<StoredTransactionRow, "isManualOverride" | "isTransfer" | "isTransferManual"> & {
          isManualOverride: number;
          isTransfer: number;
          isTransferManual: number;
        })
      | undefined;
    if (!row) {
      continue;
    }
    rows.push({
      ...row,
      isManualOverride: row.isManualOverride === 1,
      isTransfer: row.isTransfer === 1,
      isTransferManual: row.isTransferManual === 1,
    });
  }
  return rows;
}

export function snapshotTransactionKeys(db: AntibudgetDb): Set<string> {
  const rows = db
    .prepare("SELECT account_id AS accountId, fitid FROM transactions")
    .all() as unknown as TransactionKey[];
  return new Set(rows.map((row) => `${row.accountId}\0${row.fitid}`));
}

export interface TransactionClassificationSnapshot {
  accountId: number;
  fitid: string;
  classification: TransactionClassification;
}

export function listTransactionClassificationSnapshots(
  db: AntibudgetDb,
): TransactionClassificationSnapshot[] {
  const rows = db
    .prepare(
      `
    SELECT
      account_id AS accountId,
      fitid,
      category_id AS categoryId,
      is_manual_override AS isManualOverride,
      is_transfer AS isTransfer,
      is_transfer_manual AS isTransferManual
    FROM transactions
  `,
    )
    .all() as unknown as Array<
    Omit<TransactionClassificationSnapshot, "classification"> & {
      categoryId: number | null;
      isManualOverride: number;
      isTransfer: number;
      isTransferManual: number;
    }
  >;
  return rows.map((row) => ({
    accountId: row.accountId,
    fitid: row.fitid,
    classification: {
      categoryId: row.categoryId,
      isManualOverride: row.isManualOverride === 1,
      isTransfer: row.isTransfer === 1,
      isTransferManual: row.isTransferManual === 1,
    },
  }));
}

export function transactionKeyString(accountId: number, fitid: string): string {
  return `${accountId}\0${fitid}`;
}

export function transactionExists(
  db: AntibudgetDb,
  accountId: number,
  fitid: string,
): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM transactions WHERE account_id = ? AND fitid = ?")
    .get(accountId, fitid) as unknown as { ok: number } | undefined;
  return row !== undefined;
}

export interface ApplyCategoryUpdate {
  accountId: number;
  fitid: string;
  categoryId: number;
  markTransfer: boolean;
}

/** Updates category only when is_manual_override = 0. */
export function applyCategoryFromRules(
  db: AntibudgetDb,
  updates: ApplyCategoryUpdate[],
): number {
  const stmt = db.prepare(`
    UPDATE transactions
    SET
      category_id = ?,
      is_transfer = CASE WHEN ? = 1 AND is_transfer_manual = 0 THEN 1 ELSE is_transfer END
    WHERE account_id = ? AND fitid = ? AND is_manual_override = 0
  `);
  let changed = 0;
  for (const update of updates) {
    const result = stmt.run(
      update.categoryId,
      update.markTransfer ? 1 : 0,
      update.accountId,
      update.fitid,
    );
    changed += Number(result.changes);
  }
  return changed;
}

/**
 * Future dedup when banks change FITIDs: compute a stable hash from
 * (account_id, posted_at, amount_cents, normalized payee/memo) and
 * INSERT OR IGNORE on fitid_hash when fitid collisions fail. M1 stores NULL.
 */
export function documentFitidHashFallback(): string {
  return "fitid_hash reserved for FITID rotation; M1 dedup uses (account_id, fitid) only.";
}

export function runInTransaction(db: AntibudgetDb, fn: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    fn();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
