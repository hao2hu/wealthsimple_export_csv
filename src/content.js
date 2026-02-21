(() => {
  const activitiesById = new Map();
  const activityRecordById = new Map();
  const orderDetailsByExternalId = new Map();
  const securityById = new Map();
  const knownAccountIds = new Set();
  const UI_ID = "ws-activity-exporter-panel";
  const UI_TAB_ID = "ws-activity-exporter-tab";
  const UI_STATUS_ID = "ws-activity-exporter-status";
  const UI_ACCOUNT_SELECT_ID = "ws-export-account-select";
  const BTN_ID = "ws-activity-exporter-btn";
  const ALL_ACCOUNTS_VALUE = "__ALL__";
  const DAY_MS = 24 * 60 * 60 * 1000;
  let panelVisibility = "open";

  function injectInterceptor() {
    const script = document.createElement("script");
    script.src = browser.runtime.getURL("src/injected.js");
    script.async = false;
    (document.head || document.documentElement).appendChild(script);
    script.onload = () => script.remove();
  }

  function getActivityDate(activity) {
    const raw =
      activity.date ||
      activity.createdAt ||
      activity.occurredAt ||
      activity.settledAt ||
      activity.timestamp;
    const d = raw ? new Date(raw) : null;
    return d && !Number.isNaN(d.getTime()) ? d : null;
  }

  function getByPath(obj, path) {
    if (!obj || !path) return undefined;
    return path.split(".").reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
  }

  function findFirstDeepValue(input, keys) {
    if (!input || typeof input !== "object") return undefined;
    const queue = [input];
    const seen = new Set();
    while (queue.length) {
      const node = queue.shift();
      if (!node || typeof node !== "object" || seen.has(node)) continue;
      seen.add(node);

      for (const key of keys) {
        if (node[key] !== undefined && node[key] !== null && node[key] !== "") {
          return node[key];
        }
      }

      for (const value of Object.values(node)) {
        if (value && typeof value === "object") queue.push(value);
      }
    }
    return undefined;
  }

  function toLocalDateInputValue(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function toStartOfDayIso(dateInputValue) {
    if (!dateInputValue) return null;
    const d = new Date(`${dateInputValue}T00:00:00`);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  function toEndOfDayIso(dateInputValue) {
    if (!dateInputValue) return null;
    const d = new Date(`${dateInputValue}T23:59:59.999`);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  function registerAccountId(value) {
    if (!value) return false;
    const id = String(value).trim();
    if (!id) return false;
    if (knownAccountIds.has(id)) return false;
    knownAccountIds.add(id);
    return true;
  }

  function getAllKnownAccountIds() {
    return Array.from(knownAccountIds).sort((a, b) => a.localeCompare(b));
  }

  function getSelectedAccountIds() {
    const select = document.getElementById(UI_ACCOUNT_SELECT_ID);
    const known = getAllKnownAccountIds();
    if (!select) return known;

    const selected = Array.from(select.selectedOptions).map((opt) => opt.value);
    if (!selected.length || selected.includes(ALL_ACCOUNTS_VALUE)) return known;
    return selected.filter((v) => v !== ALL_ACCOUNTS_VALUE);
  }

  function updateAccountSelector() {
    const select = document.getElementById(UI_ACCOUNT_SELECT_ID);
    if (!select) return;

    const previousSelected = new Set(
      Array.from(select.selectedOptions).map((opt) => opt.value)
    );
    const keepAllSelected =
      previousSelected.size === 0 || previousSelected.has(ALL_ACCOUNTS_VALUE);

    select.innerHTML = "";
    const allOption = document.createElement("option");
    allOption.value = ALL_ACCOUNTS_VALUE;
    allOption.textContent = "(all)";
    allOption.selected = keepAllSelected;
    select.appendChild(allOption);

    const accountIds = getAllKnownAccountIds();
    accountIds.forEach((id) => {
      const option = document.createElement("option");
      option.value = id;
      option.textContent = id;
      option.selected = !keepAllSelected && previousSelected.has(id);
      select.appendChild(option);
    });
  }

  function amountToNumber(value, fallback = "") {
    if (value == null) return fallback;
    if (typeof value === "number") return value;
    if (typeof value === "string") {
      const cleaned = value.replace(/[,$]/g, "").trim();
      const parsed = Number(cleaned);
      return Number.isNaN(parsed) ? fallback : parsed;
    }
    if (typeof value === "object") {
      if (value.amount != null) {
        const raw = Number(value.amount);
        if (Number.isNaN(raw)) return fallback;

        if (typeof value.fractionalDigits === "number") {
          return raw / Math.pow(10, value.fractionalDigits);
        }
        if (typeof value.scale === "number") {
          return raw / Math.pow(10, value.scale);
        }
        if (Number.isInteger(raw) && Math.abs(raw) >= 1000) {
          return raw / 100;
        }
        return raw;
      }
      if (value.value != null) return amountToNumber(value.value, fallback);
    }
    return fallback;
  }

  function formatTwoDecimals(value) {
    const n = amountToNumber(value, 0);
    return Number(n).toFixed(2);
  }

  function processGraphqlPacket(packet) {
    if (!packet || typeof packet !== "object") return;
    const operationName = packet.operationName || "";
    const variables = packet.variables || {};
    const data = packet.data || {};

    if (operationName === "FetchAccountFinancials") {
      const ids = Array.isArray(variables.ids) ? variables.ids : [];
      let changed = false;
      ids.forEach((id) => {
        const accountId = String(id || "").trim();
        if (!accountId) return;
        if (accountId.toLowerCase().includes("cash")) return;
        if (registerAccountId(accountId)) changed = true;
      });
      if (changed) updateAccountSelector();
      return;
    }

    if (operationName === "FetchSecurity" && data.security) {
      const security = data.security;
      const securityId = variables.securityId || security.id;
      if (securityId) {
        securityById.set(String(securityId), security);
        refreshHydrationStatus();
      }
      return;
    }

    if (
      operationName === "FetchSoOrdersExtendedOrder" &&
      data.soOrdersExtendedOrder &&
      variables.externalId
    ) {
      orderDetailsByExternalId.set(
        String(variables.externalId),
        data.soOrdersExtendedOrder
      );
      refreshHydrationStatus();
    }
  }

  function getOrderDetails(activity) {
    const candidateIds = [
      activity.externalCanonicalId,
      activity.externalId,
      activity.canonicalId
    ];
    for (const id of candidateIds) {
      if (!id) continue;
      const details = orderDetailsByExternalId.get(String(id));
      if (details) return details;
    }
    return null;
  }

  function shouldRequestOrderDetails(activity) {
    const externalId =
      activity.externalCanonicalId || activity.externalId || activity.canonicalId || "";
    return Boolean(externalId);
  }

  function requestEnrichment(activities) {
    const securityIds = [];
    const orderExternalIds = [];
    const seenSecurity = new Set();
    const seenOrderExternal = new Set();

    activities.forEach((activity) => {
      const securityId = activity.securityId ? String(activity.securityId) : "";
      if (securityId && !securityById.has(securityId) && !seenSecurity.has(securityId)) {
        seenSecurity.add(securityId);
        securityIds.push(securityId);
      }

      if (shouldRequestOrderDetails(activity)) {
        const externalId = String(
          activity.externalCanonicalId || activity.externalId || activity.canonicalId || ""
        );
        if (externalId && !orderDetailsByExternalId.has(externalId) && !seenOrderExternal.has(externalId)) {
          seenOrderExternal.add(externalId);
          orderExternalIds.push(externalId);
        }
      }
    });

    return { securityIds, orderExternalIds };
  }

  function getHydrationCounts() {
    const activities = Array.from(activitiesById.values());
    const orderIds = new Set();
    const securityIds = new Set();

    activities.forEach((activity) => {
      if (shouldRequestOrderDetails(activity)) {
        const externalId = String(
          activity.externalCanonicalId || activity.externalId || activity.canonicalId || ""
        );
        if (externalId) orderIds.add(externalId);
      }
      if (activity.securityId) securityIds.add(String(activity.securityId));
    });

    let hydratedOrders = 0;
    orderIds.forEach((id) => {
      if (orderDetailsByExternalId.has(id)) hydratedOrders += 1;
    });
    let hydratedSecurities = 0;
    securityIds.forEach((id) => {
      if (securityById.has(id)) hydratedSecurities += 1;
    });

    return {
      orderTotal: orderIds.size,
      orderHydrated: hydratedOrders,
      securityTotal: securityIds.size,
      securityHydrated: hydratedSecurities
    };
  }

  function refreshHydrationStatus() {
    const statusNode = document.getElementById(UI_STATUS_ID);
    if (!statusNode) return;
    const counts = getHydrationCounts();
    statusNode.textContent =
      `Hydration: orders ${counts.orderHydrated}/${counts.orderTotal}, ` +
      `securities ${counts.securityHydrated}/${counts.securityTotal}`;
  }

  function waitForEnrichment(requestId, timeoutMs = 30000) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        window.removeEventListener("WS_ENRICH_DONE", onDone);
        window.removeEventListener("message", onMessage);
        resolve({ timedOut: true });
      }, timeoutMs);

      function onDone(event) {
        const detail = event?.detail || {};
        if (detail.requestId !== requestId) return;
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        window.removeEventListener("WS_ENRICH_DONE", onDone);
        window.removeEventListener("message", onMessage);
        resolve(detail);
      }

      function onMessage(event) {
        const data = event?.data;
        if (!data || data.source !== "WS_INJECTED" || data.type !== "ENRICH_DONE") return;
        if (data.requestId !== requestId) return;
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        window.removeEventListener("WS_ENRICH_DONE", onDone);
        window.removeEventListener("message", onMessage);
        resolve(data);
      }

      window.addEventListener("WS_ENRICH_DONE", onDone);
      window.addEventListener("message", onMessage);
    });
  }

  function waitForFeedFetch(requestId, timeoutMs = 60000) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        window.removeEventListener("message", onMessage);
        resolve({ timedOut: true, ok: false, error: "feed request timeout" });
      }, timeoutMs);

      function onMessage(event) {
        const data = event?.data;
        if (!data || data.source !== "WS_INJECTED" || data.type !== "FETCH_FEED_DONE") return;
        if (data.requestId !== requestId) return;
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        window.removeEventListener("message", onMessage);
        resolve(data);
      }

      window.addEventListener("message", onMessage);
    });
  }

  async function fetchActivityFeedForExport(accountIds, fromDate, toDate) {
    const requestId = `feed-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const donePromise = waitForFeedFetch(requestId);

    activitiesById.clear();
    activityRecordById.clear();
    refreshHydrationStatus();

    window.postMessage(
      {
        source: "WS_CONTENT",
        type: "FETCH_FEED_REQUEST",
        requestId,
        accountIds,
        startDate: toStartOfDayIso(fromDate),
        endDate: toEndOfDayIso(toDate)
      },
      "*"
    );
    return donePromise;
  }

  async function hydrateDetailsBeforeExport() {
    const activities = Array.from(activitiesById.values());
    const { securityIds, orderExternalIds } = requestEnrichment(activities);
    if (!securityIds.length && !orderExternalIds.length) {
      return { skipped: true };
    }

    const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const donePromise = waitForEnrichment(requestId);
    window.postMessage(
      {
        source: "WS_CONTENT",
        type: "ENRICH_REQUEST",
        requestId,
        securityIds,
        orderExternalIds
      },
      "*"
    );
    return donePromise;
  }

  function extractCurrency(activity) {
    const orderDetails = getOrderDetails(activity);
    return (
      orderDetails?.securityCurrency ||
      activity.currency ||
      activity.amount?.currency ||
      activity.netAmount?.currency ||
      activity.unitPrice?.currency ||
      activity.price?.currency ||
      "CAD"
    );
  }

  function formatWsSymbol(rawSymbol, activity, currency) {
    if (!rawSymbol) return "";
    const symbol = String(rawSymbol).trim();
    if (!symbol || symbol.includes(".")) return symbol;
    if (symbol === "CAD" || symbol === "USD") return symbol;

    const security = securityById.get(String(activity.securityId || ""));
    const primaryMic = security?.stock?.primaryMic || "";
    const primaryExchange = security?.stock?.primaryExchange || "";
    const securityName = String(security?.stock?.name || "").toUpperCase();

    const exchangeHints = `${primaryMic}|${primaryExchange}`.toUpperCase();
    const isNeoLike =
      exchangeHints.includes("NEO") ||
      exchangeHints.includes("CBOE") ||
      exchangeHints.includes("XNEO");
    const isTsx = exchangeHints.includes("TSX") || exchangeHints.includes("XTSE");

    if (isNeoLike) return `${symbol}.NE`;
    if (securityName.includes("CDR")) return `${symbol}.NE`;
    if (isTsx) {
      return `${symbol}.TO`;
    }

    return symbol;
  }

  function extractSymbol(activity, currency) {
    const security = securityById.get(String(activity.securityId || ""));
    const symbol =
      activity.assetSymbol ||
      security?.stock?.symbol ||
      activity.symbol ||
      activity.ticker ||
      "";
    return formatWsSymbol(symbol, activity, currency);
  }

  function extractQuantity(activity) {
    const orderDetails = getOrderDetails(activity);
    const fromActivity = activity.assetQuantity;
    if (fromActivity != null && fromActivity !== "") {
      return amountToNumber(fromActivity, fromActivity);
    }

    const direct =
      orderDetails?.filledQuantity ??
      orderDetails?.submittedQuantity ??
      activity.quantity ??
      activity.units ??
      activity.shares ??
      activity.shareQuantity ??
      activity.numberOfShares ??
      getByPath(activity, "details.quantity") ??
      getByPath(activity, "order.filledQuantity");

    if (direct !== undefined && direct !== null && direct !== "") {
      return amountToNumber(direct, direct);
    }

    const deep = findFirstDeepValue(activity, [
      "quantity",
      "units",
      "shares",
      "shareQuantity",
      "numberOfShares",
      "filledQuantity"
    ]);
    if (deep === undefined) return "";
    return amountToNumber(deep, deep);
  }

  function extractUnitPrice(activity) {
    const orderDetails = getOrderDetails(activity);
    const detailPrice = orderDetails?.averageFilledPrice;
    if (detailPrice != null && detailPrice !== "") {
      return amountToNumber(detailPrice, "");
    }

    const direct =
      activity.unitPrice ||
      activity.pricePerUnit ||
      activity.price ||
      activity.averagePrice ||
      activity.executionPrice ||
      activity.fillPrice ||
      getByPath(activity, "details.unitPrice");
    if (direct != null) return amountToNumber(direct, "");

    const deep = findFirstDeepValue(activity, [
      "unitPrice",
      "pricePerUnit",
      "price",
      "averagePrice",
      "executionPrice",
      "fillPrice"
    ]);
    if (deep != null) return amountToNumber(deep, "");
    return "";
  }

  function mapActivityType(activity) {
    const baseType = String(activity.activityType || activity.type || activity.action || "");
    if (baseType === "DIY_BUY") return "BUY";
    if (baseType === "DIY_SELL") return "SELL";
    return baseType;
  }

  function normalizeActivity(activity) {
    const date = getActivityDate(activity);
    const currency = extractCurrency(activity);
    const orderDetails = getOrderDetails(activity);
    const mappedType = mapActivityType(activity);
    const baseAccount =
      activity.account?.displayName ||
      activity.account?.name ||
      activity.accountName ||
      activity.accountId ||
      orderDetails?.canonicalAccountId ||
      "";

    let account = baseAccount;
    let activityType = mappedType;

    if (mappedType === "INTERNAL_TRANSFER") {
      const accountId = String(activity.accountId || "");
      const opposingAccountId = String(activity.opposingAccountId || "");
      const subType = String(activity.subType || "").toUpperCase();
      const fromAccount = subType === "SOURCE" ? accountId : opposingAccountId;
      const toAccount = subType === "DESTINATION" ? accountId : opposingAccountId;
      if (fromAccount.toLowerCase().includes("cash") && toAccount) {
        account = toAccount;
        activityType = "DEPOSIT";
      }
    }

    let symbol = extractSymbol(activity, currency);
    if (activityType === "DEPOSIT" || activityType === "INTEREST") {
      symbol = `$CASH-${currency === "USD" ? "USD" : "CAD"}`;
    }

    const quantity = extractQuantity(activity);
    const unitPrice = extractUnitPrice(activity);
    const fee = amountToNumber(
      activity.fee ||
        activity.fees ||
        activity.totalFee ||
        orderDetails?.filledTotalFee ||
        orderDetails?.submittedTotalFee,
      0
    );
    const amount = amountToNumber(
      activity.amount ||
        activity.netAmount ||
        activity.totalAmount ||
        orderDetails?.submittedNetValue,
      0
    );

    return {
      id: activity.id || activity.activityId || `${activity.type || "activity"}-${date?.toISOString() || "unknown"}-${symbol}-${amount}`,
      dateIso: date ? date.toISOString() : "",
      dateCsv: date ? date.toISOString() : "",
      account,
      symbol,
      quantity: quantity === null || quantity === undefined ? "" : quantity,
      activityType,
      unitPrice,
      currency,
      fee,
      amount
    };
  }

  function csvEscape(value) {
    const text = String(value ?? "");
    if (text.includes(",") || text.includes("\"") || text.includes("\n")) {
      return `"${text.replace(/"/g, "\"\"")}"`;
    }
    return text;
  }

  function toCsv(rows) {
    const headers = [
      "date",
      "account",
      "symbol",
      "quantity",
      "activityType",
      "unitPrice",
      "currency",
      "fee",
      "amount"
    ];
    const lines = rows.map((row) =>
      [
        row.dateCsv,
        row.account,
        row.symbol,
        row.quantity,
        row.activityType,
        row.unitPrice,
        row.currency,
        row.fee,
        formatTwoDecimals(row.amount)
      ]
        .map(csvEscape)
        .join(",")
    );
    return `${headers.join(",")}\n${lines.join("\n")}`;
  }

  function applyDateFilter(rows, fromDate, toDate) {
    const from = fromDate ? new Date(`${fromDate}T00:00:00`) : null;
    const to = toDate ? new Date(`${toDate}T23:59:59.999`) : null;
    return rows.filter((row) => {
      if (!row.dateIso) return false;
      const d = new Date(row.dateIso);
      if (from && d < from) return false;
      if (to && d > to) return false;
      return true;
    });
  }

  function downloadCsv(csvText, fromDate, toDate) {
    const blob = new Blob([csvText], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const fromPart = fromDate || "all";
    const toPart = toDate || "all";
    a.href = url;
    a.download = `wealthsimple_activity_${fromPart}_to_${toPart}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function isActivityPage() {
    const url = window.location.href.toLowerCase();
    return url.includes("activity");
  }

  function ensurePanel() {
    if (!isActivityPage()) {
      const existing = document.getElementById(UI_ID);
      if (existing) existing.remove();
      const tab = document.getElementById(UI_TAB_ID);
      if (tab) tab.remove();
      return;
    }

    let tab = document.getElementById(UI_TAB_ID);
    if (!tab) {
      tab = document.createElement("button");
      tab.id = UI_TAB_ID;
      tab.type = "button";
      tab.textContent = "CSV";
      tab.style.cssText = [
        "position:fixed",
        "right:0",
        "top:45%",
        "transform:translateY(-50%)",
        "z-index:2147483647",
        "background:#111827",
        "color:#f9fafb",
        "border:1px solid #374151",
        "border-right:none",
        "border-radius:8px 0 0 8px",
        "padding:10px 8px",
        "font-size:12px",
        "cursor:pointer",
        "display:none"
      ].join(";");
      tab.addEventListener("click", () => {
        panelVisibility = "open";
        ensurePanel();
      });
      document.documentElement.appendChild(tab);
    }

    if (panelVisibility !== "open") {
      const existing = document.getElementById(UI_ID);
      if (existing) existing.remove();
      tab.style.display = "block";
      return;
    }

    tab.style.display = "none";
    if (document.getElementById(UI_ID)) return;

    const panel = document.createElement("div");
    panel.id = UI_ID;
    panel.style.cssText = [
      "position: fixed",
      "top: 16px",
      "right: 16px",
      "z-index: 2147483647",
      "background: #111827",
      "color: #f9fafb",
      "padding: 12px",
      "border-radius: 10px",
      "font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
      "font-size: 12px",
      "box-shadow: 0 10px 25px rgba(0,0,0,0.25)",
      "display: grid",
      "gap: 8px"
    ].join(";");

    const header = document.createElement("div");
    header.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:12px;";
    const title = document.createElement("div");
    title.textContent = "CSV Export";
    title.style.fontWeight = "700";
    const controls = document.createElement("div");
    controls.style.cssText = "display:flex;gap:6px;";
    const minimizeBtn = document.createElement("button");
    minimizeBtn.type = "button";
    minimizeBtn.textContent = "_";
    minimizeBtn.style.cssText =
      "background:#1f2937;color:#f9fafb;border:1px solid #374151;border-radius:6px;padding:2px 7px;cursor:pointer;";
    minimizeBtn.addEventListener("click", () => {
      panelVisibility = "minimized";
      ensurePanel();
    });
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.textContent = "x";
    closeBtn.style.cssText =
      "background:#1f2937;color:#f9fafb;border:1px solid #374151;border-radius:6px;padding:2px 7px;cursor:pointer;";
    closeBtn.addEventListener("click", () => {
      panelVisibility = "closed";
      ensurePanel();
    });
    controls.appendChild(minimizeBtn);
    controls.appendChild(closeBtn);
    header.appendChild(title);
    header.appendChild(controls);

    const status = document.createElement("div");
    status.id = UI_STATUS_ID;
    status.style.cssText = "color:#9ca3af;font-size:11px;";

    const body = document.createElement("div");
    body.style.cssText = "display:grid;gap:8px;";

    const fromWrap = document.createElement("label");
    fromWrap.textContent = "From";
    fromWrap.style.display = "grid";
    fromWrap.style.gap = "4px";
    const fromInput = document.createElement("input");
    fromInput.type = "date";
    fromInput.id = "ws-export-from-date";
    fromInput.style.cssText =
      "background:#1f2937;color:#f9fafb;border:1px solid #374151;border-radius:6px;padding:6px;";
    fromWrap.appendChild(fromInput);

    const toWrap = document.createElement("label");
    toWrap.textContent = "To";
    toWrap.style.display = "grid";
    toWrap.style.gap = "4px";
    const toInput = document.createElement("input");
    toInput.type = "date";
    toInput.id = "ws-export-to-date";
    toInput.style.cssText =
      "background:#1f2937;color:#f9fafb;border:1px solid #374151;border-radius:6px;padding:6px;";
    toWrap.appendChild(toInput);

    const today = new Date();
    const sevenDaysAgo = new Date(today.getTime() - 7 * DAY_MS);
    fromInput.value = toLocalDateInputValue(sevenDaysAgo);
    toInput.value = toLocalDateInputValue(today);

    const button = document.createElement("button");
    button.id = BTN_ID;
    button.type = "button";
    button.textContent = "Export CSV";
    button.style.cssText = [
      "background:#10b981",
      "border:none",
      "color:#06281f",
      "font-weight:700",
      "padding:8px 10px",
      "border-radius:8px",
      "cursor:pointer"
    ].join(";");

    const accountWrap = document.createElement("label");
    accountWrap.textContent = "Accounts";
    accountWrap.style.display = "grid";
    accountWrap.style.gap = "4px";
    const accountSelect = document.createElement("select");
    accountSelect.id = UI_ACCOUNT_SELECT_ID;
    accountSelect.multiple = true;
    accountSelect.size = 6;
    accountSelect.style.cssText =
      "background:#1f2937;color:#f9fafb;border:1px solid #374151;border-radius:6px;padding:6px;min-width:360px;";
    accountSelect.addEventListener("change", () => {
      const selected = Array.from(accountSelect.selectedOptions).map((opt) => opt.value);
      if (selected.includes(ALL_ACCOUNTS_VALUE) && selected.length > 1) {
        Array.from(accountSelect.options).forEach((opt) => {
          opt.selected = opt.value === ALL_ACCOUNTS_VALUE;
        });
      }
    });
    const accountHint = document.createElement("div");
    accountHint.textContent = "Cmd/Ctrl-click for multiple, or choose (all).";
    accountHint.style.cssText = "color:#9ca3af;font-size:11px;";
    accountWrap.appendChild(accountSelect);
    accountWrap.appendChild(accountHint);

    const dateRow = document.createElement("div");
    dateRow.style.cssText = "display:flex;align-items:end;gap:8px;";

    const actionRow = document.createElement("div");
    actionRow.style.cssText = "display:flex;align-items:center;gap:8px;";

    button.addEventListener("click", async () => {
      button.disabled = true;
      const originalText = button.textContent;
      const accountIds = getSelectedAccountIds();
      if (!accountIds.length) {
        alert("No accounts available. Load activity data first.");
        button.disabled = false;
        return;
      }

      button.textContent = "Fetching feed...";
      try {
        const feedResult = await fetchActivityFeedForExport(
          accountIds,
          fromInput.value,
          toInput.value
        );
        if (!feedResult || feedResult.ok === false) {
          alert(
            `Unable to fetch activity feed: ${
              feedResult?.error || "unknown error"
            }`
          );
          return;
        }

        button.textContent = "Hydrating...";
        await hydrateDetailsBeforeExport();
      } finally {
        button.textContent = originalText;
        button.disabled = false;
      }

      const allRows = Array.from(activitiesById.values())
        .map(normalizeActivity)
        .filter((row) => row.dateIso)
        .sort((a, b) => (a.dateIso < b.dateIso ? -1 : 1));

      const filtered = applyDateFilter(allRows, fromInput.value, toInput.value);
      if (!filtered.length) {
        alert("No matching activities in the selected date range.");
        return;
      }

      const csv = toCsv(filtered);
      downloadCsv(csv, fromInput.value, toInput.value);
    });

    dateRow.appendChild(fromWrap);
    dateRow.appendChild(toWrap);
    actionRow.appendChild(button);
    body.appendChild(accountWrap);
    body.appendChild(dateRow);
    body.appendChild(actionRow);
    panel.appendChild(header);
    panel.appendChild(status);
    panel.appendChild(body);
    document.documentElement.appendChild(panel);
    updateAccountSelector();
    refreshHydrationStatus();
  }

  function onActivities(activities) {
    if (!Array.isArray(activities)) return;

    activities.forEach((activity) => {
      const key =
        activity.id ||
        activity.activityId ||
        activity.canonicalId ||
        activity.externalCanonicalId ||
        JSON.stringify([
          activity.createdAt || activity.date || activity.timestamp || "",
          activity.type || activity.activityType || "",
          activity.symbol || activity.ticker || "",
          activity.amount?.amount || activity.netAmount?.amount || activity.amount || ""
        ]);

      const existing = activityRecordById.get(key);
      if (existing) {
        Object.assign(existing, activity);
        activitiesById.set(key, existing);
        return;
      }

      activityRecordById.set(key, activity);
      activitiesById.set(key, activity);
    });
    refreshHydrationStatus();
  }

  function handleRouteChanges() {
    let lastHref = location.href;
    const observer = new MutationObserver(() => {
      if (location.href !== lastHref) {
        lastHref = location.href;
        ensurePanel();
      }
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true
    });
    window.addEventListener("popstate", ensurePanel);
    window.addEventListener("hashchange", ensurePanel);
  }

  window.addEventListener("WS_DATA_INTERCEPTED", (event) => {
    onActivities(event.detail);
  });

  window.addEventListener("WS_GRAPHQL_INTERCEPTED", (event) => {
    processGraphqlPacket(event.detail || {});
  });

  injectInterceptor();
  handleRouteChanges();
  window.addEventListener("DOMContentLoaded", ensurePanel, { once: true });
  ensurePanel();
})();
