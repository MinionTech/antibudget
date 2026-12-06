import { resolvePaths } from "./config.js";
import {
  getAccountByAcctId,
  getOrCreateCategory,
  getTransactionClassification,
  openDatabase,
  runInTransaction,
  setTransactionCategoryManual,
  setTransactionTransfer,
  type AntibudgetDb,
} from "./db.js";
import { recordCategoryHistory } from "./history.js";

export interface SetCategoryOptions {
  acctId: string;
  fitid: string;
  categoryName: string;
  home?: string;
  recordHistory?: boolean;
}

export interface SetTransferOptions {
  acctId: string;
  fitid: string;
  isTransfer: boolean;
  home?: string;
  recordHistory?: boolean;
}

function mutateTransactionClassification(
  db: AntibudgetDb,
  acctId: string,
  fitid: string,
  recordHistory: boolean,
  applyUpdate: (accountId: number) => boolean,
): boolean {
  const account = getAccountByAcctId(db, acctId);
  if (!account) {
    throw new Error(`Unknown account: ${acctId}`);
  }
  let updated = false;
  runInTransaction(db, () => {
    const before = getTransactionClassification(db, account.id, fitid);
    if (!before) {
      throw new Error(`Transaction not found: ${acctId} / ${fitid}`);
    }
    updated = applyUpdate(account.id);
    if (!updated) {
      throw new Error(`Transaction not found: ${acctId} / ${fitid}`);
    }
    if (recordHistory) {
      const after = getTransactionClassification(db, account.id, fitid);
      if (!after) {
        throw new Error(`Transaction not found: ${acctId} / ${fitid}`);
      }
      recordCategoryHistory(db, account.id, fitid, before, after);
    }
  });
  return updated;
}

export function setManualTransactionCategoryInDb(
  db: AntibudgetDb,
  options: Omit<SetCategoryOptions, "home">,
): boolean {
  return mutateTransactionClassification(
    db,
    options.acctId,
    options.fitid,
    options.recordHistory !== false,
    (accountId) => {
      const categoryId = getOrCreateCategory(db, options.categoryName);
      return setTransactionCategoryManual(db, accountId, options.fitid, categoryId);
    },
  );
}

export function setManualTransactionTransferInDb(
  db: AntibudgetDb,
  options: Omit<SetTransferOptions, "home">,
): boolean {
  return mutateTransactionClassification(
    db,
    options.acctId,
    options.fitid,
    options.recordHistory !== false,
    (accountId) => setTransactionTransfer(db, accountId, options.fitid, options.isTransfer),
  );
}

export function setManualTransactionCategory(options: SetCategoryOptions): boolean {
  const paths = resolvePaths({ home: options.home, createDirs: false });
  const db = openDatabase(paths.dbPath);
  try {
    return setManualTransactionCategoryInDb(db, options);
  } finally {
    db.close();
  }
}

export function setManualTransactionTransfer(options: SetTransferOptions): boolean {
  const paths = resolvePaths({ home: options.home, createDirs: false });
  const db = openDatabase(paths.dbPath);
  try {
    return setManualTransactionTransferInDb(db, options);
  } finally {
    db.close();
  }
}
