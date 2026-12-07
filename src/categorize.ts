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

    let rulesLoaded = 0;
    let transactionsConsidered = 0;
    let transactionsUpdated = 0;
    let categoryChanges: IngestCategoryChange[] = [];

    runInTransaction(db, () => {
      const transactions = listAllTransactions(db);
      rulesLoaded = rulesFile.rules.length;
      transactionsConsidered = transactions.length;
      const updates: ApplyCategoryUpdate[] = [];
      const changes: IngestCategoryChange[] = [];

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
        changes.push({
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

      categoryChanges = changes;
      transactionsUpdated = applyCategoryFromRules(db, updates);
      if (options.recordHistory && changes.length > 0) {
        recordIngestHistory(db, [], [], [], changes, []);
      }
    });

    return {
      rulesLoaded,
      transactionsConsidered,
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
