import { resolvePaths, type AntibudgetPaths } from "./config.js";
import {
  applyCategoryFromRules,
  getOrCreateCategory,
  listAllTransactions,
  openDatabase,
  runInTransaction,
  type AntibudgetDb,
  type ApplyCategoryUpdate,
} from "./db.js";
import {
  ensureDefaultRulesFile,
  findFirstMatchingRule,
  loadRules,
  type RulesFile,
} from "./rules.js";
import { recordIngestHistory, type IngestCategoryChange } from "./history.js";

export interface CategorizeResult {
  rulesLoaded: number;
  transactionsConsidered: number;
  transactionsUpdated: number;
  defaultRulesCreated: boolean;
  categoryChanges: IngestCategoryChange[];
}

export interface CategorizeOptions {
  paths?: AntibudgetPaths;
  db?: AntibudgetDb;
  rules?: RulesFile;
  createDefaultRules?: boolean;
  /** When true with createDefaultRules, write rules.yaml only (do not apply to transactions). */
  initRulesOnly?: boolean;
  /** When true, record a reversible history entry in the same transaction. */
  recordHistory?: boolean;
}

export function categorizeTransactions(options: CategorizeOptions = {}): CategorizeResult {
  const paths = options.paths ?? resolvePaths({ createDirs: true });
  const ownsDb = !options.db;
  const db = options.db ?? openDatabase(paths.dbPath);

  try {
    let defaultRulesCreated = false;
    if (options.createDefaultRules) {
      defaultRulesCreated = ensureDefaultRulesFile(paths.rulesPath);
    }

    const rulesFile = options.rules ?? loadRules(paths);

    if (options.createDefaultRules && options.initRulesOnly) {
      return {
        rulesLoaded: rulesFile.rules.length,
        transactionsConsidered: 0,
        transactionsUpdated: 0,
        defaultRulesCreated,
        categoryChanges: [],
      };
    }

    const transactions = listAllTransactions(db);
    const updates: ApplyCategoryUpdate[] = [];
    const categoryChanges: IngestCategoryChange[] = [];

    for (const tx of transactions) {
      if (tx.isManualOverride) {
        continue;
      }
      const match = findFirstMatchingRule(rulesFile.rules, {
        payee: tx.payee,
        memo: tx.memo,
        amountCents: tx.amountCents,
      });
      if (!match) {
        continue;
      }
      const categoryId = getOrCreateCategory(db, match.rule.category);
      const needsTransfer = match.rule.markTransfer === true && !tx.isTransferManual;
      if (tx.categoryId === categoryId && (!needsTransfer || tx.isTransfer)) {
        continue;
      }
      const before = {
        categoryId: tx.categoryId,
        isManualOverride: tx.isManualOverride,
        isTransfer: tx.isTransfer,
        isTransferManual: tx.isTransferManual,
      };
      const after = {
        categoryId,
        isManualOverride: false,
        isTransfer: needsTransfer ? true : tx.isTransfer,
        isTransferManual: tx.isTransferManual,
      };
      categoryChanges.push({
        accountId: tx.accountId,
        fitid: tx.fitid,
        before,
        after,
      });
      updates.push({
        accountId: tx.accountId,
        fitid: tx.fitid,
        categoryId,
        markTransfer: match.rule.markTransfer === true,
      });
    }

    let transactionsUpdated = 0;
    runInTransaction(db, () => {
      transactionsUpdated = applyCategoryFromRules(db, updates);
      if (options.recordHistory && categoryChanges.length > 0) {
        recordIngestHistory(db, [], [], [], categoryChanges, []);
      }
    });

    return {
      rulesLoaded: rulesFile.rules.length,
      transactionsConsidered: transactions.length,
      transactionsUpdated,
      defaultRulesCreated,
      categoryChanges,
    };
  } finally {
    if (ownsDb) {
      db.close();
    }
  }
}
