(function () {
  const { fetch: originalFetch } = window;
  const ORDER_BRANCHES = ["TR", "RI"];
  let graphqlEndpoint = "/graphql";
  let graphqlHeaders = {};
  const SECURITY_QUERY = `
    query FetchSecurity($securityId: ID!) {
      security(id: $securityId) {
        id
        stock {
          symbol
          primaryExchange
          primaryMic
          name
          __typename
        }
        __typename
      }
    }
  `;
  const ORDER_QUERY = `
    query FetchSoOrdersExtendedOrder($branchId: String!, $externalId: String!) {
      soOrdersExtendedOrder(branchId: $branchId, externalId: $externalId) {
        averageFilledPrice
        filledQuantity
        submittedQuantity
        filledTotalFee
        submittedTotalFee
        submittedNetValue
        securityCurrency
        canonicalAccountId
        __typename
      }
    }
  `;
  const ACTIVITY_FEED_QUERY = `
    query FetchActivityFeedItems($first: Int, $cursor: Cursor, $condition: ActivityCondition, $orderBy: [ActivitiesOrderBy!] = OCCURRED_AT_DESC) {
      activityFeedItems(
        first: $first
        after: $cursor
        condition: $condition
        orderBy: $orderBy
      ) {
        edges {
          node {
            accountId
            occurredAt
            type
            subType
            amount
            amountSign
            assetQuantity
            assetSymbol
            canonicalId
            externalCanonicalId
            currency
            securityId
            opposingAccountId
            fees
            __typename
          }
          __typename
        }
        pageInfo {
          hasNextPage
          endCursor
          __typename
        }
        __typename
      }
    }
  `;
  let enrichChain = Promise.resolve();

  function extractUrl(input) {
    if (!input) return "";
    if (typeof input === "string") return input;
    if (typeof input.url === "string") return input.url;
    return String(input);
  }

  function headersToObject(headersLike) {
    if (!headersLike) return {};
    try {
      const headers = new Headers(headersLike);
      const out = {};
      headers.forEach((value, key) => {
        out[key] = value;
      });
      return out;
    } catch (_) {
      return {};
    }
  }

  function captureGraphqlContext(args) {
    const input = args[0];
    const init = args[1] && typeof args[1] === "object" ? args[1] : {};
    const url = extractUrl(input);
    if (!url.includes("/graphql")) return;

    graphqlEndpoint = url;
    const initHeaders = headersToObject(init.headers);
    const inputHeaders = headersToObject(input && input.headers);
    const merged = { ...inputHeaders, ...initHeaders };
    delete merged["content-length"];
    delete merged["host"];
    graphqlHeaders = merged;
  }

  function isLikelyActivityNode(node) {
    if (!node || typeof node !== "object") return false;
    const hasDate =
      typeof node.createdAt === "string" ||
      typeof node.occurredAt === "string" ||
      typeof node.settledAt === "string" ||
      typeof node.date === "string" ||
      typeof node.timestamp === "string";
    const hasType = typeof node.type === "string" || typeof node.activityType === "string";
    const hasAmount =
      node.amount != null || node.netAmount != null || node.price != null || node.unitPrice != null;
    return hasDate && (hasType || hasAmount);
  }

  function collectActivities(input, output) {
    if (!input || typeof input !== "object") return;

    if (Array.isArray(input)) {
      for (const item of input) collectActivities(item, output);
      return;
    }

    if (isLikelyActivityNode(input)) {
      output.push(input);
    }

    for (const value of Object.values(input)) {
      if (!value || typeof value !== "object") continue;
      if (Array.isArray(value)) {
        for (const item of value) collectActivities(item, output);
        continue;
      }
      if (Array.isArray(value.edges)) {
        value.edges.forEach((edge) => {
          if (edge && edge.node) collectActivities(edge.node, output);
        });
      }
      collectActivities(value, output);
    }
  }

  function dispatchActivities(data) {
    const activities = [];
    collectActivities(data, activities);
    if (!activities.length) return;

    const deduped = [];
    const seen = new Set();
    for (const activity of activities) {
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
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(activity);
      }
    }

    window.dispatchEvent(
      new CustomEvent("WS_DATA_INTERCEPTED", {
        detail: deduped
      })
    );
  }

  function parseGraphqlRequest(args) {
    const request = args[1];
    if (!request || typeof request !== "object") {
      return { operationName: "", variables: {} };
    }

    const body = request.body;
    if (!body || typeof body !== "string") {
      return { operationName: "", variables: {} };
    }

    try {
      const parsed = JSON.parse(body);
      return {
        operationName: parsed.operationName || "",
        variables: parsed.variables || {}
      };
    } catch (_) {
      return { operationName: "", variables: {} };
    }
  }

  function dispatchGraphqlPacket(operationName, variables, data) {
    window.dispatchEvent(
      new CustomEvent("WS_GRAPHQL_INTERCEPTED", {
        detail: {
          operationName: operationName || "",
          variables: variables || {},
          data: data || {}
        }
      })
    );
  }

  async function postGraphql(operationName, variables, query) {
    const headers = {
      ...graphqlHeaders,
      "content-type": "application/json"
    };
    const response = await originalFetch(graphqlEndpoint, {
      method: "POST",
      credentials: "include",
      headers,
      body: JSON.stringify({
        operationName,
        variables,
        query
      })
    });
    const payload = await response.clone().json().catch(() => null);
    if (payload && typeof payload === "object") {
      const data = payload.data || payload;
      dispatchActivities(data);
      dispatchGraphqlPacket(operationName, variables, data);
    }
    return { response, payload };
  }

  async function fetchSecurityDetails(securityId) {
    await postGraphql("FetchSecurity", { securityId }, SECURITY_QUERY);
  }

  async function fetchOrderDetails(externalId) {
    for (const branchId of ORDER_BRANCHES) {
      const { payload } = await postGraphql(
        "FetchSoOrdersExtendedOrder",
        { branchId, externalId },
        ORDER_QUERY
      );
      if (payload?.data?.soOrdersExtendedOrder) return;
    }
  }

  async function fetchActivityFeedPages(accountIds, startDate, endDate) {
    let cursor = null;
    let pageCount = 0;
    let itemCount = 0;
    let hasNext = true;

    while (hasNext) {
      const condition = { accountIds };
      if (startDate) condition.startDate = startDate;
      if (endDate) condition.endDate = endDate;

      const variables = {
        first: 50,
        cursor,
        condition,
        orderBy: "OCCURRED_AT_DESC"
      };
      const { payload } = await postGraphql(
        "FetchActivityFeedItems",
        variables,
        ACTIVITY_FEED_QUERY
      );
      const connection = payload?.data?.activityFeedItems;
      const edges = Array.isArray(connection?.edges) ? connection.edges : [];
      itemCount += edges.length;
      pageCount += 1;

      hasNext = Boolean(connection?.pageInfo?.hasNextPage);
      cursor = connection?.pageInfo?.endCursor || null;
      if (!cursor) hasNext = false;
      await new Promise((resolve) => setTimeout(resolve, 35));
    }

    return { pageCount, itemCount };
  }

  async function runEnrichment(detail) {
    const securityIds = Array.isArray(detail.securityIds) ? detail.securityIds : [];
    const orderExternalIds = Array.isArray(detail.orderExternalIds)
      ? detail.orderExternalIds
      : [];

    for (const securityId of securityIds) {
      try {
        await fetchSecurityDetails(securityId);
      } catch (_) {}
      await new Promise((resolve) => setTimeout(resolve, 30));
    }

    for (const externalId of orderExternalIds) {
      try {
        await fetchOrderDetails(externalId);
      } catch (_) {}
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  }

  window.addEventListener("message", (event) => {
    const data = event?.data;
    if (!data || data.source !== "WS_CONTENT" || data.type !== "ENRICH_REQUEST") return;
    const detail = {
      requestId: data.requestId || "",
      securityIds: Array.isArray(data.securityIds) ? data.securityIds : [],
      orderExternalIds: Array.isArray(data.orderExternalIds) ? data.orderExternalIds : []
    };

    enrichChain = enrichChain.then(async () => {
      await runEnrichment(detail);
      window.dispatchEvent(
        new CustomEvent("WS_ENRICH_DONE", {
          detail: {
            requestId: detail.requestId || "",
            securityCount: detail.securityIds.length,
            orderCount: detail.orderExternalIds.length
          }
        })
      );
      window.postMessage(
        {
          source: "WS_INJECTED",
          type: "ENRICH_DONE",
          requestId: detail.requestId || "",
          securityCount: detail.securityIds.length,
          orderCount: detail.orderExternalIds.length
        },
        "*"
      );
    });
  });

  window.addEventListener("message", (event) => {
    const data = event?.data;
    if (!data || data.source !== "WS_CONTENT" || data.type !== "FETCH_FEED_REQUEST") return;
    const requestId = data.requestId || "";
    const accountIds = Array.isArray(data.accountIds) ? data.accountIds : [];
    const startDate = data.startDate || null;
    const endDate = data.endDate || null;

    enrichChain = enrichChain.then(async () => {
      let ok = true;
      let errorMessage = "";
      let pageCount = 0;
      let itemCount = 0;
      try {
        const result = await fetchActivityFeedPages(accountIds, startDate, endDate);
        pageCount = result.pageCount;
        itemCount = result.itemCount;
      } catch (error) {
        ok = false;
        errorMessage = error && error.message ? String(error.message) : "feed fetch failed";
      }

      window.postMessage(
        {
          source: "WS_INJECTED",
          type: "FETCH_FEED_DONE",
          requestId,
          ok,
          error: errorMessage,
          pageCount,
          itemCount
        },
        "*"
      );
    });
  });

  window.fetch = async (...args) => {
    captureGraphqlContext(args);
    const response = await originalFetch(...args);
    const url = extractUrl(args[0]);
    if (!url.includes("/graphql")) return response;
    const { operationName, variables } = parseGraphqlRequest(args);

    const clone = response.clone();
    clone
      .json()
      .then((payload) => {
        if (payload && typeof payload === "object") {
          const data = payload.data || payload;
          dispatchActivities(data);
          dispatchGraphqlPacket(operationName, variables, data);
        }
      })
      .catch(() => {});

    return response;
  };

  console.log("Wealthsimple Interceptor Active");
})();
