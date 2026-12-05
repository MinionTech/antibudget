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

async function loadNetWorth() {
  const res = await fetch("/api/reports/net-worth");
  if (!res.ok) throw new Error("net-worth failed");
  return res.json();
}

async function loadCashflow() {
  const res = await fetch("/api/reports/cashflow");
  if (!res.ok) throw new Error("cashflow failed");
  return res.json();
}

async function loadIncomeExpenseMatrix(months) {
  const qs = months ? `?months=${encodeURIComponent(months)}` : "";
  const res = await fetch(`/api/reports/income-expense${qs}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "income-expense matrix failed");
  }
  return res.json();
}

async function loadBreakdown(from, to) {
  const params = new URLSearchParams();
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  const qs = params.toString();
  const res = await fetch(`/api/reports/breakdown${qs ? `?${qs}` : ""}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "breakdown failed");
  }
  return res.json();
}

async function loadCategoryTransactions(categoryName, from, to) {
  const params = new URLSearchParams();
  if (categoryName === null) {
    params.set("uncategorized", "1");
  } else {
    params.set("category", categoryName);
  }
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  const res = await fetch(`/api/reports/breakdown/transactions?${params.toString()}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "drill-down failed");
  }
  return res.json();
}

function renderCards(netWorth) {
  const root = document.getElementById("summary-cards");
  if (!root) return;
  root.replaceChildren();

  const nw = document.createElement("div");
  nw.className = "card";
  nw.innerHTML = `<h2>Net worth (ledger)</h2>`;
  const val = document.createElement("div");
  val.className = "value";
  if (netWorth.totalCents === null) {
    val.textContent = "—";
    const note = document.createElement("div");
    note.className = "note";
    note.textContent = "No ledger balances on accounts yet (OFX LEDGERBAL).";
    nw.appendChild(val);
    nw.appendChild(note);
  } else {
    val.textContent = formatCents(netWorth.totalCents);
    nw.appendChild(val);
  }
  root.appendChild(nw);

  const aom = document.createElement("div");
  aom.className = "card";
  aom.innerHTML = `<h2>Age of Money</h2>`;
  const aomVal = document.createElement("div");
  aomVal.className = "value";
  aomVal.textContent = netWorth.ageOfMoney.available ? "—" : "N/A";
  const aomNote = document.createElement("div");
  aomNote.className = "note";
  aomNote.textContent = netWorth.ageOfMoney.reason;
  aom.appendChild(aomVal);
  aom.appendChild(aomNote);
  root.appendChild(aom);
}

function renderCashflow(rows) {
  const root = document.getElementById("cashflow-chart");
  if (!root) return;
  root.replaceChildren();
  if (!rows.length) {
    root.textContent = "No data yet.";
    return;
  }
  const maxIncome = Math.max(...rows.map((r) => r.incomeCents), 1);
  const maxExpense = Math.max(...rows.map((r) => Math.abs(r.expenseCents)), 1);
  for (const row of rows) {
    const wrap = document.createElement("div");
    wrap.className = "bar-row";
    const monthLabel = document.createElement("span");
    monthLabel.textContent = row.month;
    wrap.appendChild(monthLabel);
    const track = document.createElement("div");
    track.className = "bar-track";
    const incomeBar = document.createElement("div");
    incomeBar.className = "bar-fill";
    incomeBar.style.width = `${(row.incomeCents / maxIncome) * 100}%`;
    incomeBar.title = `Income ${formatCents(row.incomeCents)}`;
    const expenseBar = document.createElement("div");
    expenseBar.className = "bar-fill expense";
    expenseBar.style.width = `${(Math.abs(row.expenseCents) / maxExpense) * 100}%`;
    expenseBar.title = `Expenses ${formatCents(row.expenseCents)}`;
    track.appendChild(incomeBar);
    track.appendChild(expenseBar);
    wrap.appendChild(track);
    const net = document.createElement("span");
    net.className = amountClass(row.netCents);
    net.textContent = formatCents(row.netCents);
    wrap.appendChild(net);
    root.appendChild(wrap);
  }
}

let currentRange = { from: "", to: "" };
let selectedCategoryKey;
let anchorMonth = "";
let drilldownSeq = 0;
let breakdownSeq = 0;

function categoryKey(categoryName) {
  return categoryName === null ? "__uncategorized__" : `cat:${categoryName}`;
}

function categoryLabel(categoryName) {
  return categoryName ?? "(uncategorized)";
}

function shiftMonth(yyyyMm, deltaMonths) {
  const [yStr, mStr] = yyyyMm.split("-");
  const total = Number.parseInt(yStr, 10) * 12 + (Number.parseInt(mStr, 10) - 1) + deltaMonths;
  const year = Math.floor(total / 12);
  const month = ((total % 12) + 12) % 12 + 1;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
}

function computePresetRange(preset) {
  if (preset === "all") {
    return { from: "", to: "" };
  }
  if (preset === "last-3-months") {
    return { from: shiftMonth(anchorMonth, -2), to: anchorMonth };
  }
  if (preset === "ytd") {
    const year = anchorMonth.slice(0, 4);
    return { from: `${year}-01`, to: anchorMonth };
  }
  return { from: anchorMonth, to: anchorMonth };
}

function setActivePreset(activePreset) {
  for (const btn of document.querySelectorAll(".preset-btn")) {
    if (btn instanceof HTMLButtonElement) {
      btn.setAttribute("aria-pressed", String(btn.dataset.preset === activePreset));
    }
  }
}

function clearDrilldownPanel() {
  const panel = document.getElementById("drilldown-panel");
  if (panel) panel.hidden = true;
  const tbody = document.getElementById("drilldown-body");
  if (tbody) tbody.replaceChildren();
}

function hideDrilldown() {
  ++drilldownSeq;
  selectedCategoryKey = undefined;
  clearDrilldownPanel();
  for (const row of document.querySelectorAll("#monthly-body tr.selected-row")) {
    row.classList.remove("selected-row");
  }
}

function renderDrilldown(categoryName, transactions) {
  const panel = document.getElementById("drilldown-panel");
  const title = document.getElementById("drilldown-title");
  const tbody = document.getElementById("drilldown-body");
  if (!panel || !title || !tbody) return;

  title.textContent = `${categoryLabel(categoryName)} (${transactions.length})`;
  tbody.replaceChildren();

  if (!transactions.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 5;
    td.textContent = "No matching transactions in this range.";
    tr.appendChild(td);
    tbody.appendChild(tr);
  } else {
    for (const tx of transactions) {
      const tr = document.createElement("tr");
      const dateTd = document.createElement("td");
      dateTd.textContent = tx.postedAt.slice(0, 10);
      const acctTd = document.createElement("td");
      acctTd.textContent = tx.acctId;
      const payeeTd = document.createElement("td");
      payeeTd.textContent = tx.payee ?? "";
      const memoTd = document.createElement("td");
      memoTd.textContent = tx.memo ?? "";
      const amtTd = document.createElement("td");
      amtTd.className = amountClass(tx.amountCents);
      amtTd.textContent = formatCents(tx.amountCents);
      tr.append(dateTd, acctTd, payeeTd, memoTd, amtTd);
      tbody.appendChild(tr);
    }
  }

  panel.hidden = false;
}

async function openDrilldown(categoryName) {
  const key = categoryKey(categoryName);
  if (selectedCategoryKey === key) {
    hideDrilldown();
    return;
  }
  selectedCategoryKey = key;
  for (const tr of document.querySelectorAll("#monthly-body tr")) {
    if (tr instanceof HTMLTableRowElement) {
      tr.classList.toggle("selected-row", tr.dataset.categoryKey === key);
    }
  }
  const seq = ++drilldownSeq;
  clearDrilldownPanel();
  try {
    const data = await loadCategoryTransactions(categoryName, currentRange.from, currentRange.to);
    if (seq !== drilldownSeq) return;
    renderDrilldown(categoryName, data.transactions);
  } catch (err) {
    if (seq === drilldownSeq) {
      hideDrilldown();
    }
    throw err;
  }
}

function renderBreakdownTable(rows) {
  const tbody = document.getElementById("monthly-body");
  if (!tbody) return;
  tbody.replaceChildren();
  if (!rows.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 4;
    td.textContent = "No transactions in selected range.";
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }
  for (const row of rows) {
    const tr = document.createElement("tr");
    const key = categoryKey(row.categoryName);
    tr.dataset.categoryKey = key;
    if (selectedCategoryKey === key) {
      tr.classList.add("selected-row");
    }

    const catTd = document.createElement("td");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "category-btn";
    btn.textContent = categoryLabel(row.categoryName);
    btn.addEventListener("click", () => {
      openDrilldown(row.categoryName).catch((err) => window.alert(String(err)));
    });
    catTd.appendChild(btn);

    const totalTd = document.createElement("td");
    totalTd.className = amountClass(row.totalCents);
    totalTd.textContent = formatCents(row.totalCents);

    const shareTd = document.createElement("td");
    shareTd.textContent =
      row.spendingSharePct === null ? "—" : `${row.spendingSharePct.toFixed(1)}%`;

    const countTd = document.createElement("td");
    countTd.textContent = String(row.transactionCount);

    tr.append(catTd, totalTd, shareTd, countTd);
    tbody.appendChild(tr);
  }
}

/** Lightweight SVG links: Income column → category sinks for negative totals. */
function renderSankey(rows) {
  const svg = document.getElementById("sankey");
  if (!svg) return;
  while (svg.firstChild) svg.removeChild(svg.firstChild);

  const income = rows
    .filter((r) => r.totalCents > 0)
    .reduce((s, r) => s + r.totalCents, 0);
  const expenses = rows.filter((r) => r.totalCents < 0);
  if (income === 0 && expenses.length === 0) {
    const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
    t.setAttribute("x", "12");
    t.setAttribute("y", "24");
    t.textContent = "No categorized flow for this period.";
    svg.appendChild(t);
    return;
  }

  const ns = "http://www.w3.org/2000/svg";
  const leftX = 20;
  const midX = 180;
  const rightX = 320;
  const top = 20;

  function rect(x, y, w, h, fill) {
    const r = document.createElementNS(ns, "rect");
    r.setAttribute("x", String(x));
    r.setAttribute("y", String(y));
    r.setAttribute("width", String(w));
    r.setAttribute("height", String(h));
    r.setAttribute("fill", fill);
    r.setAttribute("rx", "3");
    svg.appendChild(r);
    return { x, y, w, h };
  }

  function path(d, opacity) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    p.setAttribute("fill", "#3366cc");
    p.setAttribute("opacity", String(opacity));
    svg.appendChild(p);
  }

  const hasIncome = income > 0;
  const incomeH = hasIncome ? Math.min(120, 40 + income / 5000) : 0;
  if (hasIncome) {
    rect(leftX, top, 36, incomeH, "#0a7a2f");
    const label = document.createElementNS(ns, "text");
    label.setAttribute("x", String(leftX));
    label.setAttribute("y", String(top + incomeH + 14));
    label.setAttribute("font-size", "11");
    label.textContent = "Inflow";
    svg.appendChild(label);
  }

  let y = top;
  const step = Math.min(28, Math.max(16, 180 / Math.max(expenses.length, 1)));
  for (const row of expenses) {
    const h = Math.min(step, Math.max(12, Math.abs(row.totalCents) / 800));
    rect(rightX, y, 36, h, "#b00020");
    const t = document.createElementNS(ns, "text");
    t.setAttribute("x", String(rightX + 42));
    t.setAttribute("y", String(y + h / 2 + 4));
    t.setAttribute("font-size", "10");
    t.textContent = (row.categoryName ?? "?").slice(0, 18);
    svg.appendChild(t);
    if (hasIncome) {
      const yMid = y + h / 2;
      path(
        `M ${leftX + 36} ${top + incomeH / 2} C ${midX} ${top + incomeH / 2}, ${midX} ${yMid}, ${rightX} ${yMid} L ${rightX} ${y + h} C ${midX} ${y + h}, ${midX} ${top + incomeH / 2}, ${leftX + 36} ${top + incomeH / 2} Z`,
        0.25,
      );
    }
    y += step;
  }
}

async function refreshBreakdown() {
  const fromInput = document.getElementById("range-from");
  const toInput = document.getElementById("range-to");
  const nextRange = {
    from: fromInput instanceof HTMLInputElement ? fromInput.value : "",
    to: toInput instanceof HTMLInputElement ? toInput.value : "",
  };
  const reqSeq = ++breakdownSeq;

  const data = await loadBreakdown(nextRange.from, nextRange.to);
  if (reqSeq !== breakdownSeq) return;
  currentRange = nextRange;

  const summary = document.getElementById("range-summary");
  if (summary) {
    const periodText =
      data.from && data.to
        ? data.from === data.to
          ? data.from
          : `${data.from} to ${data.to}`
        : data.from
          ? `from ${data.from}`
          : data.to
            ? `through ${data.to}`
            : "All time";
    summary.textContent = `${periodText} · Spending ${formatCents(data.totalSpendingCents)} · Income ${formatCents(data.totalIncomeCents)}`;
  }

  const stillPresent = data.rows.find((r) => categoryKey(r.categoryName) === selectedCategoryKey);
  if (!stillPresent) {
    hideDrilldown();
  }
  renderBreakdownTable(data.rows);
  renderSankey(data.rows);

  if (stillPresent) {
    const seq = ++drilldownSeq;
    clearDrilldownPanel();
    try {
      const txData = await loadCategoryTransactions(
        stillPresent.categoryName,
        currentRange.from,
        currentRange.to,
      );
      if (seq === drilldownSeq && reqSeq === breakdownSeq) {
        renderDrilldown(stillPresent.categoryName, txData.transactions);
      }
    } catch (err) {
      if (seq === drilldownSeq && reqSeq === breakdownSeq) {
        hideDrilldown();
      }
      throw err;
    }
  }
}

let matrixSeq = 0;

function setActiveMatrixButton(months) {
  for (const btn of document.querySelectorAll(".matrix-btn")) {
    if (btn instanceof HTMLButtonElement) {
      btn.setAttribute("aria-pressed", String(btn.dataset.matrixMonths === months));
    }
  }
}

function appendMatrixRow(tbody, label, monthlyCents, averageCents, totalCents, className = "") {
  const tr = document.createElement("tr");
  if (className) tr.className = className;

  const labelTd = document.createElement("td");
  labelTd.textContent = label;
  tr.appendChild(labelTd);

  for (const value of monthlyCents) {
    const td = document.createElement("td");
    td.className = `num ${value === 0 ? "" : amountClass(value)}`.trim();
    td.textContent = value === 0 ? "$0.00" : formatCents(value);
    tr.appendChild(td);
  }

  const avgTd = document.createElement("td");
  avgTd.className = `num ${averageCents === 0 ? "" : amountClass(averageCents)}`.trim();
  avgTd.textContent = averageCents === 0 ? "$0.00" : formatCents(averageCents);
  tr.appendChild(avgTd);

  const totalTd = document.createElement("td");
  totalTd.className = `num ${totalCents === 0 ? "" : amountClass(totalCents)}`.trim();
  totalTd.textContent = totalCents === 0 ? "$0.00" : formatCents(totalCents);
  tr.appendChild(totalTd);

  tbody.appendChild(tr);
}

function appendMatrixGroupHeader(tbody, label, colCount) {
  const tr = document.createElement("tr");
  tr.className = "matrix-group-row";
  const td = document.createElement("td");
  td.colSpan = colCount;
  td.textContent = label;
  tr.appendChild(td);
  tbody.appendChild(tr);
}

function renderIncomeExpenseMatrix(report) {
  const thead = document.getElementById("income-expense-head");
  const tbody = document.getElementById("income-expense-body");
  const summary = document.getElementById("matrix-summary");
  if (!thead || !tbody) return;

  thead.replaceChildren();
  tbody.replaceChildren();

  if (!report.months.length) {
    if (summary) summary.textContent = "No non-transfer transactions yet.";
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.textContent = "No data yet.";
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  if (summary) {
    summary.textContent = `${report.months[0]} to ${report.months[report.months.length - 1]} (${report.months.length} mo) · Net ${formatCents(report.netTotalCents)}`;
  }

  const headTr = document.createElement("tr");
  for (const [idx, col] of ["Category", ...report.months, "Average", "Total"].entries()) {
    const th = document.createElement("th");
    if (idx > 0) th.className = "num";
    th.textContent = col;
    headTr.appendChild(th);
  }
  thead.appendChild(headTr);

  const colCount = report.months.length + 3;
  appendMatrixGroupHeader(tbody, "Income", colCount);
  for (const row of report.incomeRows) {
    appendMatrixRow(
      tbody,
      categoryLabel(row.categoryName),
      row.monthlyCents,
      row.averageCents,
      row.totalCents,
    );
  }
  appendMatrixRow(
    tbody,
    "Total Income",
    report.incomeSubtotalByMonth,
    report.incomeAverageCents,
    report.incomeTotalCents,
    "matrix-subtotal-row",
  );

  appendMatrixGroupHeader(tbody, "Expenses", colCount);
  for (const row of report.expenseRows) {
    appendMatrixRow(
      tbody,
      categoryLabel(row.categoryName),
      row.monthlyCents,
      row.averageCents,
      row.totalCents,
    );
  }
  appendMatrixRow(
    tbody,
    "Total Expenses",
    report.expenseSubtotalByMonth,
    report.expenseAverageCents,
    report.expenseTotalCents,
    "matrix-subtotal-row",
  );

  appendMatrixRow(
    tbody,
    "Net Income",
    report.netByMonth,
    report.netAverageCents,
    report.netTotalCents,
    "matrix-net-row",
  );
}

async function refreshIncomeExpenseMatrix(months = "12") {
  const seq = ++matrixSeq;
  const report = await loadIncomeExpenseMatrix(months);
  if (seq !== matrixSeq) return;
  setActiveMatrixButton(months);
  renderIncomeExpenseMatrix(report);
}

async function saveAccountName(acctId, name) {
  const res = await fetch("/api/accounts/name", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ acctId, name }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to update account name");
  }
  return res.json();
}

let netWorthSeq = 0;
const accountDraftNames = new Map();

async function refreshNetWorthViews() {
  const seq = ++netWorthSeq;
  const netWorth = await loadNetWorth();
  if (seq !== netWorthSeq) return;
  renderCards(netWorth);
  renderAccountBalances(netWorth);
  renderNetWorthHistory(netWorth.history || []);
}

function renderAccountBalances(netWorth) {
  const tbody = document.getElementById("account-balances-body");
  if (!tbody) return;
  tbody.replaceChildren();

  const accounts = netWorth.accounts || [];
  if (!accounts.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 4;
    td.textContent = "No accounts imported yet.";
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const acct of accounts) {
    const tr = document.createElement("tr");

    const nameTd = document.createElement("td");
    const form = document.createElement("form");
    form.className = "account-name-form";
    const input = document.createElement("input");
    input.type = "text";
    input.className = "account-name-input";
    const persistedName = acct.name || "";
    input.value = accountDraftNames.has(acct.acctId)
      ? accountDraftNames.get(acct.acctId)
      : persistedName;
    input.placeholder = acct.acctId;
    input.maxLength = 100;
    input.setAttribute("aria-label", `Friendly name for ${acct.acctId}`);
    input.addEventListener("input", () => {
      if (input.value === persistedName) {
        accountDraftNames.delete(acct.acctId);
      } else {
        accountDraftNames.set(acct.acctId, input.value);
      }
    });
    const saveBtn = document.createElement("button");
    saveBtn.type = "submit";
    saveBtn.textContent = "Save";
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      saveBtn.disabled = true;
      try {
        await saveAccountName(acct.acctId, input.value.trim() || null);
        accountDraftNames.delete(acct.acctId);
        await refreshNetWorthViews();
      } catch (err) {
        window.alert(String(err));
      } finally {
        saveBtn.disabled = false;
      }
    });
    form.appendChild(input);
    form.appendChild(saveBtn);
    nameTd.appendChild(form);
    tr.appendChild(nameTd);

    const idTd = document.createElement("td");
    idTd.textContent = acct.acctId;
    tr.appendChild(idTd);

    const balTd = document.createElement("td");
    balTd.className = "num";
    if (acct.ledgerBalanceCents === null) {
      balTd.textContent = "—";
    } else {
      balTd.classList.add(amountClass(acct.ledgerBalanceCents));
      balTd.textContent = formatCents(acct.ledgerBalanceCents);
    }
    tr.appendChild(balTd);

    const asOfTd = document.createElement("td");
    asOfTd.textContent = acct.balanceAsOf ? acct.balanceAsOf.slice(0, 10) : "—";
    tr.appendChild(asOfTd);

    tbody.appendChild(tr);
  }
}

function renderNetWorthHistory(history) {
  const root = document.getElementById("net-worth-history");
  if (!root) return;
  root.replaceChildren();
  if (!history.length) {
    root.textContent = "No balance history yet.";
    return;
  }
  const maxAbs = Math.max(...history.map((p) => Math.abs(p.totalCents)), 1);
  for (const point of history) {
    const wrap = document.createElement("div");
    wrap.className = "bar-row";
    const monthLabel = document.createElement("span");
    monthLabel.textContent = point.month;
    wrap.appendChild(monthLabel);
    const track = document.createElement("div");
    track.className = "bar-track";
    const bar = document.createElement("div");
    bar.className = point.totalCents < 0 ? "bar-net-neg" : "bar-net-pos";
    bar.style.width = `${(Math.abs(point.totalCents) / maxAbs) * 100}%`;
    bar.title = `${point.month}: ${formatCents(point.totalCents)}`;
    track.appendChild(bar);
    wrap.appendChild(track);
    const val = document.createElement("span");
    val.className = `num ${amountClass(point.totalCents)}`;
    val.textContent = formatCents(point.totalCents);
    wrap.appendChild(val);
    root.appendChild(wrap);
  }
}

async function init() {
  const [netWorth, cashflow] = await Promise.all([loadNetWorth(), loadCashflow()]);
  renderCards(netWorth);
  renderAccountBalances(netWorth);
  renderNetWorthHistory(netWorth.history || []);
  renderCashflow(cashflow.rows);

  const now = new Date();
  anchorMonth = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const initialMonth = cashflow.rows.length
    ? cashflow.rows[cashflow.rows.length - 1].month
    : anchorMonth;

  const fromInput = document.getElementById("range-from");
  const toInput = document.getElementById("range-to");
  if (fromInput instanceof HTMLInputElement) fromInput.value = initialMonth;
  if (toInput instanceof HTMLInputElement) toInput.value = initialMonth;
  setActivePreset(initialMonth === anchorMonth ? "this-month" : "");

  for (const btn of document.querySelectorAll(".preset-btn")) {
    btn.addEventListener("click", () => {
      if (!(btn instanceof HTMLButtonElement)) return;
      const preset = btn.dataset.preset || "this-month";
      const next = computePresetRange(preset);
      if (fromInput instanceof HTMLInputElement) fromInput.value = next.from;
      if (toInput instanceof HTMLInputElement) toInput.value = next.to;
      setActivePreset(preset);
      refreshBreakdown().catch((err) => window.alert(String(err)));
    });
  }

  document.getElementById("apply-range")?.addEventListener("click", () => {
    setActivePreset("");
    refreshBreakdown().catch((err) => window.alert(String(err)));
  });

  document.getElementById("drilldown-close")?.addEventListener("click", hideDrilldown);

  for (const btn of document.querySelectorAll(".matrix-btn")) {
    btn.addEventListener("click", () => {
      if (!(btn instanceof HTMLButtonElement)) return;
      const months = btn.dataset.matrixMonths || "12";
      refreshIncomeExpenseMatrix(months).catch((err) => window.alert(String(err)));
    });
  }

  await Promise.all([refreshBreakdown(), refreshIncomeExpenseMatrix("12")]);
}

init().catch((err) => {
  console.error(err);
  window.alert(String(err));
});
