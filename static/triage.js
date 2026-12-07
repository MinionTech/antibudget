function formatCents(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  const remainder = abs % 100;
  return `${sign}$${dollars}.${String(remainder).padStart(2, "0")}`;
}

function amountClass(cents) {
  return cents < 0 ? "amount-negative" : "amount-positive";
}

/** @type {{ id: number; name: string }[]} */
let categories = [];
/** @type {{ acctId: string; name: string | null }[]} */
let accounts = [];
/** @type {"uncategorized" | "all"} */
let currentMode = "uncategorized";
/** @type {number} */
let loadGeneration = 0;
/** @type {number} */
let loadsInFlight = 0;
/** @type {number} */
let categoriesGeneration = 0;
/** @type {number} */
let accountsGeneration = 0;

async function loadCategories() {
  const generation = ++categoriesGeneration;
  const res = await fetch("/api/categories");
  if (!res.ok) throw new Error("Failed to load categories");
  const data = await res.json();
  if (generation !== categoriesGeneration) {
    return false;
  }
  categories = data.categories || [];
  renderCategoryFilterOptions();
  return true;
}

async function loadAccounts() {
  const generation = ++accountsGeneration;
  const res = await fetch("/api/accounts");
  if (!res.ok) throw new Error("Failed to load accounts");
  const data = await res.json();
  if (generation !== accountsGeneration) {
    return false;
  }
  accounts = data.accounts || [];
  renderAccountFilterOptions();
  return true;
}

function loadAccountsSafe() {
  return loadAccounts().catch((err) => {
    console.error(err);
    return false;
  });
}

function renderAccountFilterOptions() {
  const select = document.getElementById("account-filter");
  if (!(select instanceof HTMLSelectElement)) return;
  const previous = select.value;
  select.replaceChildren();
  const allOpt = document.createElement("option");
  allOpt.value = "";
  allOpt.textContent = "All accounts";
  select.appendChild(allOpt);
  for (const acct of accounts) {
    const opt = document.createElement("option");
    opt.value = acct.acctId;
    opt.textContent = acct.name ? `${acct.name} (${acct.acctId})` : acct.acctId;
    select.appendChild(opt);
  }
  if ([...select.options].some((o) => o.value === previous)) {
    select.value = previous;
  }
}

function renderCategoryFilterOptions() {
  const select = document.getElementById("category-filter");
  if (!(select instanceof HTMLSelectElement)) return;
  const previous = select.value;
  select.replaceChildren();

  const allOpt = document.createElement("option");
  allOpt.value = "";
  allOpt.textContent = "All categories";
  select.appendChild(allOpt);

  const uncatOpt = document.createElement("option");
  uncatOpt.value = "special:uncategorized";
  uncatOpt.textContent = "(uncategorized)";
  select.appendChild(uncatOpt);

  for (const cat of categories) {
    const opt = document.createElement("option");
    opt.value = `cat:${cat.name}`;
    opt.textContent = cat.name;
    select.appendChild(opt);
  }
  if ([...select.options].some((o) => o.value === previous)) {
    select.value = previous;
  }
}

function populateRowCategorySelect(select, selectedName) {
  select.replaceChildren();
  const blank = document.createElement("option");
  blank.value = "";
  blank.textContent = "(choose)";
  select.appendChild(blank);
  let hasSelected = !selectedName;
  for (const cat of categories) {
    const opt = document.createElement("option");
    opt.value = cat.name;
    opt.textContent = cat.name;
    if (cat.name === selectedName) {
      opt.selected = true;
      hasSelected = true;
    }
    select.appendChild(opt);
  }
  if (selectedName && !hasSelected) {
    const fallback = document.createElement("option");
    fallback.value = selectedName;
    fallback.textContent = selectedName;
    fallback.selected = true;
    select.appendChild(fallback);
  }
  const custom = document.createElement("option");
  custom.value = "__new__";
  custom.textContent = "New category…";
  select.appendChild(custom);
  select.value = selectedName || "";
}

function categorySelect(acctId, fitid, selectedName) {
  const select = document.createElement("select");
  select.dataset.acctId = acctId;
  select.dataset.fitid = fitid;
  select.dataset.prevValue = selectedName || "";
  populateRowCategorySelect(select, selectedName);
  select.addEventListener("change", () => {
    void onCategoryChange(select);
  });
  return select;
}

function syncRowSelectOptions() {
  const tbody = document.getElementById("triage-body");
  if (!tbody) return;
  for (const sel of tbody.querySelectorAll("select")) {
    if (!(sel instanceof HTMLSelectElement)) continue;
    const prev = sel.dataset.prevValue || sel.value;
    populateRowCategorySelect(sel, prev || null);
  }
}

function rowMatchesActiveFilters(updated) {
  if (currentMode === "uncategorized") {
    if (updated.categoryName !== undefined && updated.categoryName !== null) {
      return false;
    }
  } else {
    const catFilter = document.getElementById("category-filter");
    const selectedCat = catFilter instanceof HTMLSelectElement ? catFilter.value : "";
    if (updated.categoryName !== undefined) {
      if (selectedCat === "special:uncategorized" && updated.categoryName !== null) {
        return false;
      }
      if (selectedCat.startsWith("cat:") && updated.categoryName !== selectedCat.slice(4)) {
        return false;
      }
    }
  }
  const transferFilter = document.getElementById("transfer-filter");
  const selectedTransfer =
    transferFilter instanceof HTMLSelectElement ? transferFilter.value : "all";
  if (updated.isTransfer !== undefined) {
    if (selectedTransfer === "only" && !updated.isTransfer) return false;
    if (selectedTransfer === "exclude" && updated.isTransfer) return false;
  }
  return true;
}

function findRenderedRow(acctId, fitid) {
  const tbody = document.getElementById("triage-body");
  if (!tbody || !acctId || !fitid) return null;
  for (const row of tbody.querySelectorAll("tr")) {
    if (row.dataset.acctId === acctId && row.dataset.fitid === fitid) {
      return row;
    }
  }
  return null;
}

function reconcileAfterRowEdit(el, updated) {
  const hadPending = loadsInFlight > 0;
  const wasDetached = !el.isConnected;
  loadGeneration += 1;
  const liveRow = el.isConnected
    ? el.closest("tr")
    : findRenderedRow(el.dataset.acctId, el.dataset.fitid);
  if (liveRow) {
    if (!rowMatchesActiveFilters(updated)) {
      liveRow.remove();
      updateCount();
    } else if (wasDetached) {
      if (updated.categoryName !== undefined) {
        const sel = liveRow.querySelector("select");
        if (sel instanceof HTMLSelectElement) {
          sel.dataset.prevValue = updated.categoryName || "";
          populateRowCategorySelect(sel, updated.categoryName || null);
        }
        syncRowSaveRuleButton(liveRow, updated.categoryName || null);
      }
      if (updated.isTransfer !== undefined) {
        const cb = liveRow.querySelector('input[type="checkbox"]');
        if (cb instanceof HTMLInputElement) {
          cb.checked = Boolean(updated.isTransfer);
        }
      }
    }
  }
  if (hadPending || wasDetached) {
    void loadTransactions().catch(() => {});
  }
}

async function onCategoryChange(select) {
  const prevValue = select.dataset.prevValue ?? "";
  let name = select.value;
  if (name === "__new__") {
    const entered = window.prompt("Category name");
    if (!entered?.trim()) {
      select.value = prevValue;
      return;
    }
    name = entered.trim();
  }
  if (!name) {
    select.value = prevValue;
    return;
  }

  select.disabled = true;
  const pendingRow = select.closest("tr");
  const pendingSaveBtn = pendingRow?.querySelector(".save-rule-btn");
  if (pendingSaveBtn instanceof HTMLButtonElement) {
    pendingSaveBtn.disabled = true;
  }
  try {
    const res = await fetch("/api/transactions/category", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        acctId: select.dataset.acctId,
        fitid: select.dataset.fitid,
        categoryName: name,
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      window.alert(err.error ?? "Update failed");
      select.value = prevValue;
      return;
    }
    select.dataset.prevValue = name;
    reconcileAfterRowEdit(select, { categoryName: name });
    window.dispatchEvent(
      new CustomEvent("antibudget:history-changed", {
        detail: { action: "categorize", source: "row" },
      }),
    );
    void loadCategories()
      .then((applied) => {
        if (applied) syncRowSelectOptions();
      })
      .catch(() => {});
  } catch (err) {
    window.alert(String(err));
    select.value = prevValue;
  } finally {
    select.disabled = false;
    if (pendingRow?.isConnected) {
      syncRowSaveRuleButton(pendingRow, select.dataset.prevValue || null);
    }
  }
}

function transferCheckbox(acctId, fitid, isTransfer) {
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = Boolean(isTransfer);
  input.dataset.acctId = acctId;
  input.dataset.fitid = fitid;
  input.setAttribute("aria-label", `Transfer for ${fitid}`);
  input.addEventListener("change", () => {
    void onTransferToggle(input);
  });
  return input;
}

async function onTransferToggle(input) {
  const nextChecked = input.checked;
  input.disabled = true;
  try {
    const res = await fetch("/api/transactions/transfer", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        acctId: input.dataset.acctId,
        fitid: input.dataset.fitid,
        isTransfer: nextChecked,
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      window.alert(err.error ?? "Transfer toggle failed");
      input.checked = !nextChecked;
      return;
    }
    reconcileAfterRowEdit(input, { isTransfer: nextChecked });
    window.dispatchEvent(
      new CustomEvent("antibudget:history-changed", {
        detail: { action: "transfer", source: "row" },
      }),
    );
  } catch (err) {
    window.alert(String(err));
    input.checked = !nextChecked;
  } finally {
    input.disabled = false;
  }
}

function syncRowSaveRuleButton(row, categoryName) {
  const btn = row.querySelector(".save-rule-btn");
  if (!(btn instanceof HTMLButtonElement)) return;
  const nextGen = Number(btn.dataset.saveGeneration || "0") + 1;
  btn.dataset.saveGeneration = String(nextGen);
  const hasPayee = Boolean(row.dataset.payee?.trim());
  const hasCategory = Boolean(categoryName?.trim());
  btn.disabled = !hasPayee || !hasCategory;
  btn.textContent = "Save rule";
  btn.title = btn.disabled
    ? "Requires both payee and category"
    : "Append payee_contains rule to rules.yaml";
}

function saveRuleButton(tx) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "save-rule-btn";
  const hasPayee = Boolean(tx.payee?.trim());
  const hasCategory = Boolean(tx.categoryName?.trim());
  btn.disabled = !hasPayee || !hasCategory;
  btn.textContent = "Save rule";
  btn.title = btn.disabled
    ? "Requires both payee and category"
    : "Append payee_contains rule to rules.yaml";
  btn.addEventListener("click", () => {
    void onSaveRuleClick(btn);
  });
  return btn;
}

async function onSaveRuleClick(btn) {
  const row = btn.closest("tr");
  if (!row) return;
  const defaultPayee = row.dataset.payee?.trim() ?? "";
  const sel = row.querySelector("select");
  if (!(sel instanceof HTMLSelectElement) || sel.disabled) {
    return;
  }
  const category = (sel.dataset.prevValue || sel.value).trim();
  if (!defaultPayee || !category) {
    return;
  }
  const entered = window.prompt("Save rule: payee contains (case-insensitive)", defaultPayee);
  const payeeContains = entered?.trim() ?? "";
  if (!payeeContains) {
    return;
  }
  const cb = row.querySelector('input[type="checkbox"]');
  const markTransfer = cb instanceof HTMLInputElement && cb.checked;
  const requestGen = Number(btn.dataset.saveGeneration || "0") + 1;
  btn.dataset.saveGeneration = String(requestGen);

  btn.disabled = true;
  try {
    const res = await fetch("/api/rules", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        category,
        payeeContains,
        ...(markTransfer ? { markTransfer: true } : {}),
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      window.alert(err.error ?? "Save rule failed");
      return;
    }
    const data = await res.json();
    const currentCategory = (sel.dataset.prevValue || sel.value).trim();
    if (btn.dataset.saveGeneration !== String(requestGen) || currentCategory !== category) {
      return;
    }
    if (data.possibleOverlapCategory) {
      btn.textContent = "Saved (overlap)";
      btn.title = `Saved, but an earlier rule (${data.possibleOverlapCategory}) may match first in rules.yaml`;
    } else {
      btn.textContent = data.alreadyExists ? "Exists" : "Saved";
    }
  } catch (err) {
    window.alert(String(err));
  } finally {
    if (btn.dataset.saveGeneration === String(requestGen)) {
      btn.disabled = sel.disabled;
    }
  }
}

async function runCategorizeRules(btn) {
  const statusEl = document.getElementById("categorize-status");
  btn.disabled = true;
  if (statusEl) {
    statusEl.textContent = "Running rules…";
  }
  try {
    const res = await fetch("/api/categorize", { method: "POST" });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      window.alert(err.error ?? "Categorize failed");
      if (statusEl) statusEl.textContent = "";
      return;
    }
    const data = await res.json();
    if (statusEl) {
      if (data.rulesLoaded === 0) {
        statusEl.textContent = "No rules in rules.yaml.";
      } else {
        const n = data.transactionsUpdated ?? 0;
        statusEl.textContent = `Updated ${n} transaction${n === 1 ? "" : "s"} (${data.rulesLoaded} rules).`;
      }
    }
    if ((data.transactionsUpdated ?? 0) > 0) {
      window.dispatchEvent(
        new CustomEvent("antibudget:history-changed", {
          detail: { action: "categorize", source: "rules" },
        }),
      );
    }
  } catch (err) {
    window.alert(String(err));
    if (statusEl) statusEl.textContent = "";
  } finally {
    btn.disabled = false;
  }
}

function updateCount() {
  const tbody = document.getElementById("triage-body");
  const count = document.getElementById("count");
  const n = tbody?.querySelectorAll("tr:not([data-placeholder])").length ?? 0;
  if (count) {
    count.textContent = currentMode === "uncategorized" ? `${n} uncategorized` : `${n} matching`;
  }
}

function readActiveFilters() {
  const textEl = document.getElementById("text-filter");
  const acctEl = document.getElementById("account-filter");
  const monthEl = document.getElementById("month-filter");
  const catEl = document.getElementById("category-filter");
  const transferEl = document.getElementById("transfer-filter");

  const q = textEl instanceof HTMLInputElement ? textEl.value.trim() : "";
  const acctId = acctEl instanceof HTMLSelectElement ? acctEl.value : "";
  const month = monthEl instanceof HTMLInputElement ? monthEl.value.trim() : "";
  const category = catEl instanceof HTMLSelectElement ? catEl.value : "";
  const transfer = transferEl instanceof HTMLSelectElement ? transferEl.value : "all";

  return { q, acctId, month, category, transfer };
}

function hasActiveFilter(filters) {
  return Boolean(
    filters.q ||
      filters.acctId ||
      filters.month ||
      (currentMode === "all" && filters.category) ||
      (filters.transfer && filters.transfer !== "all"),
  );
}

function emptyTransactionsMessage(filters, transactionCount) {
  if (hasActiveFilter(filters)) {
    return "No transactions match the selected filters.";
  }
  if (transactionCount === 0) {
    return "No transactions yet. Drop .ofx or .qfx exports above to import, then triage here.";
  }
  return currentMode === "uncategorized"
    ? "No uncategorized transactions — everything in the ledger is categorized."
    : "No transactions to show.";
}

async function ledgerTransactionCount() {
  const { fetchLedgerTransactionCount } = await import("/ingest-drop.js");
  return fetchLedgerTransactionCount();
}

async function syncEmptyLedgerDropZone(transactionCount) {
  const wrap = document.getElementById("ingest-drop-wrap");
  if (!wrap) return;
  if (transactionCount === 0) {
    wrap.hidden = false;
    if (!wrap.dataset.mounted) {
      const { mountIngestDropZone } = await import("/ingest-drop.js");
      mountIngestDropZone(wrap, { compact: true });
      wrap.dataset.mounted = "true";
    }
  } else {
    wrap.hidden = true;
  }
}

function setMode(mode) {
  currentMode = mode === "all" ? "all" : "uncategorized";
  for (const btn of document.querySelectorAll(".mode-btn")) {
    if (!(btn instanceof HTMLButtonElement)) continue;
    btn.setAttribute("aria-pressed", btn.dataset.mode === currentMode ? "true" : "false");
  }
  const catFilter = document.getElementById("category-filter");
  if (catFilter instanceof HTMLSelectElement) {
    catFilter.disabled = currentMode === "uncategorized";
  }
}

async function loadTransactions() {
  const generation = ++loadGeneration;
  loadsInFlight += 1;
  try {
    const filters = readActiveFilters();
    const params = new URLSearchParams();
    if (filters.q) params.set("q", filters.q);
    if (filters.acctId) params.set("account", filters.acctId);
    if (filters.month) params.set("month", filters.month);
    if (currentMode === "uncategorized") {
      params.set("uncategorized", "1");
    } else if (filters.category === "special:uncategorized") {
      params.set("uncategorized", "1");
    } else if (filters.category.startsWith("cat:")) {
      params.set("category", filters.category.slice(4));
    }
    if (filters.transfer && filters.transfer !== "all") {
      params.set("transfer", filters.transfer);
    }

    const res = await fetch(`/api/transactions?${params.toString()}`);
    if (!res.ok) {
      if (generation !== loadGeneration) {
        return;
      }
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error ?? "Failed to load transactions");
    }
    const data = await res.json();
    if (generation !== loadGeneration) {
      return;
    }
    const tbody = document.getElementById("triage-body");
    if (!tbody) return;
    tbody.replaceChildren();

    const rows = data.transactions || [];
    if (rows.length === 0) {
      const tr = document.createElement("tr");
      tr.dataset.placeholder = "true";
      const td = document.createElement("td");
      td.colSpan = 8;
      td.className = "status";
      if (hasActiveFilter(filters)) {
        td.textContent = emptyTransactionsMessage(filters, 0);
      } else {
        const transactionCount = await ledgerTransactionCount();
        if (generation !== loadGeneration) {
          return;
        }
        if (transactionCount !== null) {
          await syncEmptyLedgerDropZone(transactionCount);
        }
        if (generation !== loadGeneration) {
          return;
        }
        td.textContent =
          transactionCount === null
            ? "No transactions to show."
            : emptyTransactionsMessage(filters, transactionCount);
      }
      tr.appendChild(td);
      tbody.appendChild(tr);
      updateCount();
      return;
    }

    const wrap = document.getElementById("ingest-drop-wrap");
    if (wrap) wrap.hidden = true;

    for (const tx of rows) {
      const tr = document.createElement("tr");
      tr.dataset.acctId = tx.acctId;
      tr.dataset.fitid = tx.fitid;
      tr.dataset.payee = tx.payee ?? "";

      const postedTd = document.createElement("td");
      postedTd.textContent = tx.postedAt.slice(0, 10);
      tr.appendChild(postedTd);

      const acctTd = document.createElement("td");
      acctTd.textContent = tx.accountName || tx.acctId;
      tr.appendChild(acctTd);

      const payeeTd = document.createElement("td");
      payeeTd.textContent = tx.payee ?? "";
      tr.appendChild(payeeTd);

      const memoTd = document.createElement("td");
      memoTd.textContent = tx.memo ?? "";
      tr.appendChild(memoTd);

      const amtTd = document.createElement("td");
      amtTd.className = `num ${amountClass(tx.amountCents)}`;
      amtTd.textContent = formatCents(tx.amountCents);
      tr.appendChild(amtTd);

      const catTd = document.createElement("td");
      catTd.appendChild(categorySelect(tx.acctId, tx.fitid, tx.categoryName ?? null));
      tr.appendChild(catTd);

      const transferTd = document.createElement("td");
      transferTd.className = "transfer-cell";
      transferTd.appendChild(transferCheckbox(tx.acctId, tx.fitid, tx.isTransfer));
      tr.appendChild(transferTd);

      const ruleTd = document.createElement("td");
      ruleTd.appendChild(saveRuleButton(tx));
      tr.appendChild(ruleTd);

      tbody.appendChild(tr);
    }
    updateCount();
  } finally {
    loadsInFlight -= 1;
  }
}

function clearFilters() {
  const textEl = document.getElementById("text-filter");
  const acctEl = document.getElementById("account-filter");
  const monthEl = document.getElementById("month-filter");
  const catEl = document.getElementById("category-filter");
  const transferEl = document.getElementById("transfer-filter");
  if (textEl instanceof HTMLInputElement) textEl.value = "";
  if (acctEl instanceof HTMLSelectElement) acctEl.value = "";
  if (monthEl instanceof HTMLInputElement) monthEl.value = "";
  if (catEl instanceof HTMLSelectElement) catEl.value = "";
  if (transferEl instanceof HTMLSelectElement) transferEl.value = "all";
}

async function init() {
  const { mountHistoryControls } = await import("/history-controls.js");
  const historyMount = document.getElementById("history-controls");
  if (historyMount) {
    mountHistoryControls(historyMount);
  }
  setMode("uncategorized");
  await loadCategories();
  void loadAccountsSafe();
  await loadTransactions();

  for (const btn of document.querySelectorAll(".mode-btn")) {
    btn.addEventListener("click", () => {
      if (!(btn instanceof HTMLButtonElement)) return;
      setMode(btn.dataset.mode);
      void loadTransactions().catch((err) => window.alert(String(err)));
    });
  }

  document.getElementById("run-categorize")?.addEventListener("click", (ev) => {
    if (ev.currentTarget instanceof HTMLButtonElement) {
      void runCategorizeRules(ev.currentTarget);
    }
  });

  document.getElementById("reload")?.addEventListener("click", () => {
    void loadAccountsSafe();
    void loadTransactions().catch((err) => window.alert(String(err)));
  });

  document.getElementById("clear-filters")?.addEventListener("click", () => {
    clearFilters();
    void loadTransactions().catch((err) => window.alert(String(err)));
  });

  document.getElementById("text-filter")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      void loadTransactions().catch((err) => window.alert(String(err)));
    }
  });

  for (const id of ["account-filter", "month-filter", "category-filter", "transfer-filter"]) {
    document.getElementById(id)?.addEventListener("change", () => {
      void loadTransactions().catch((err) => window.alert(String(err)));
    });
  }

  window.addEventListener("antibudget:ingested", (ev) => {
    const failed = ev.detail?.errors ?? 0;
    if (failed > 0) {
      window.alert(`${failed} file(s) failed to import. Other files were imported.`);
    }
    void loadAccountsSafe();
    void loadCategories()
      .then(() => loadTransactions())
      .catch((err) => {
        console.error(err);
        window.alert(String(err));
      });
  });

  window.addEventListener("antibudget:history-changed", (ev) => {
    if (ev.detail?.source === "row") {
      return;
    }
    void loadAccountsSafe();
    void loadCategories()
      .then(() => loadTransactions())
      .catch((err) => {
        console.error(err);
        window.alert(String(err));
      });
  });
}

init().catch((err) => {
  console.error(err);
  window.alert(String(err));
});
