import test from "node:test";
import assert from "node:assert/strict";

import { MESSAGE } from "../src/shared/messages.js";
import { saveSettings } from "../src/shared/storage.js";
import { __test__ } from "../src/background/service-worker.js";
import {
  API_BASE,
  CONTRACT_ID,
  installFakeBrowser,
  installFetch,
  jsonResponse,
} from "./fixtures.mjs";

const { handleMessage } = __test__;

const CONTRACT_PATH = `/api/v1/contracts/${CONTRACT_ID}`;
const STATUS_PATH = `/api/v1/watchlist/${CONTRACT_ID}/status`;
const WATCHLIST_PATH = "/api/v1/watchlist";

/** Canned API used by most cases: contract indexed, not on the watchlist. */
function defaultApi(request) {
  const { method, url } = request;
  if (method === "GET" && url.pathname === CONTRACT_PATH) {
    return jsonResponse(200, {
      id: CONTRACT_ID,
      network: "testnet",
      status: "active",
    });
  }
  if (method === "GET" && url.pathname === STATUS_PATH) {
    return jsonResponse(200, { in_watchlist: false });
  }
  if (method === "POST" && url.pathname === WATCHLIST_PATH) {
    return jsonResponse(201, { in_watchlist: true });
  }
  if (
    method === "DELETE" &&
    url.pathname === `/api/v1/watchlist/${CONTRACT_ID}`
  ) {
    return jsonResponse(200, { in_watchlist: false });
  }
  if (url.pathname === "/health") {
    return jsonResponse(200, { status: "ok" });
  }
  return jsonResponse(500, { error: `unhandled ${method} ${url.pathname}` });
}

/**
 * Runs a message handler with the fake browser and a scripted API in place.
 * @param {object} options
 */
async function withEnvironment(options, run) {
  const browser = installFakeBrowser();
  const fetchStub = installFetch(options.api || defaultApi);
  try {
    if (options.settings) {
      await saveSettings(options.settings);
    }
    return await run({ browser, fetchStub });
  } finally {
    fetchStub.restore();
    browser.restore();
  }
}

test("ping identifies the product", async () => {
  await withEnvironment({}, async () => {
    const response = await handleMessage({ type: MESSAGE.ping }, {});
    assert.deepEqual(response, { ok: true, product: "Sorolens" });
  });
});

test("unsupported message types are rejected", async () => {
  await withEnvironment({}, async () => {
    const response = await handleMessage({ type: "sorolens:nope" }, {});
    assert.equal(response.ok, false);
    assert.match(response.error, /Unsupported message/);
  });
});

test("status rejects a malformed contract id without calling the API", async () => {
  await withEnvironment({}, async ({ fetchStub }) => {
    const response = await handleMessage(
      { type: MESSAGE.status, contractId: "not-an-id" },
      {}
    );
    assert.deepEqual(response, { ok: false, error: "Invalid contract ID" });
    assert.equal(fetchStub.calls.length, 0);
  });
});

test("status reports an indexed contract that is not on the watchlist", async () => {
  await withEnvironment({}, async () => {
    const response = await handleMessage(
      { type: MESSAGE.status, contractId: CONTRACT_ID },
      {}
    );
    assert.equal(response.ok, true);
    assert.equal(response.status.tracked, true);
    assert.equal(response.status.inWatchlist, false);
    assert.equal(response.status.status, "active");
  });
});

test("status caches results until force is requested", async () => {
  await withEnvironment({}, async ({ fetchStub }) => {
    await handleMessage({ type: MESSAGE.status, contractId: CONTRACT_ID }, {});
    const afterFirst = fetchStub.calls.length;
    assert.ok(afterFirst >= 2);

    await handleMessage({ type: MESSAGE.status, contractId: CONTRACT_ID }, {});
    assert.equal(
      fetchStub.calls.length,
      afterFirst,
      "second read must hit the cache"
    );

    await handleMessage(
      { type: MESSAGE.status, contractId: CONTRACT_ID, force: true },
      {}
    );
    assert.ok(fetchStub.calls.length > afterFirst, "force must refetch");
  });
});

test("statusBatch preserves the requested order", async () => {
  const otherId = "C" + "B".repeat(55);
  await withEnvironment(
    {
      api: (request) => {
        if (request.url.pathname === `/api/v1/contracts/${otherId}`) {
          return jsonResponse(404, { error: "not found" });
        }
        return defaultApi(request);
      },
    },
    async () => {
      const response = await handleMessage(
        { type: MESSAGE.statusBatch, contractIds: [CONTRACT_ID, otherId] },
        {}
      );
      assert.deepEqual(
        response.statuses.map((status) => status.contractId),
        [CONTRACT_ID, otherId]
      );
      assert.deepEqual(
        response.statuses.map((status) => status.tracked),
        [true, false]
      );
    }
  );
});

test("track registers and watchlists, then reports the new status", async () => {
  let watched = false;
  await withEnvironment(
    {
      api: (request) => {
        const { method, url } = request;
        if (method === "GET" && url.pathname === CONTRACT_PATH) {
          return jsonResponse(200, { id: CONTRACT_ID, status: "active" });
        }
        if (method === "GET" && url.pathname === STATUS_PATH) {
          return jsonResponse(200, { in_watchlist: watched });
        }
        if (method === "POST" && url.pathname === WATCHLIST_PATH) {
          watched = true;
          return jsonResponse(201, { in_watchlist: true });
        }
        return jsonResponse(500, { error: "unhandled" });
      },
    },
    async () => {
      const response = await handleMessage(
        { type: MESSAGE.track, contractId: CONTRACT_ID },
        {}
      );
      assert.equal(response.ok, true);
      assert.equal(response.outcome.registered, true);
      assert.equal(response.outcome.inWatchlist, true);
      assert.equal(response.status.inWatchlist, true);
    }
  );
});

test("track surfaces a forbidden registration as a warning", async () => {
  await withEnvironment(
    {
      api: (request) => {
        const { method, url } = request;
        if (method === "GET" && url.pathname === CONTRACT_PATH) {
          return jsonResponse(404, { error: "not found" });
        }
        if (method === "POST" && url.pathname === "/api/v1/contracts") {
          return jsonResponse(403, { error: "missing scope" });
        }
        if (method === "POST" && url.pathname === WATCHLIST_PATH) {
          return jsonResponse(201, { in_watchlist: true });
        }
        if (method === "GET" && url.pathname === STATUS_PATH) {
          return jsonResponse(200, { in_watchlist: true });
        }
        return jsonResponse(500, { error: "unhandled" });
      },
    },
    async () => {
      const response = await handleMessage(
        { type: MESSAGE.track, contractId: CONTRACT_ID },
        {}
      );
      assert.equal(response.ok, true);
      assert.equal(response.outcome.registered, false);
      assert.equal(response.outcome.inWatchlist, true);
      assert.equal(response.outcome.warnings.length, 1);
    }
  );
});

test("untrack removes the contract from the watchlist", async () => {
  await withEnvironment({}, async () => {
    const response = await handleMessage(
      { type: MESSAGE.untrack, contractId: CONTRACT_ID },
      {}
    );
    assert.equal(response.ok, true);
    assert.equal(response.status.inWatchlist, false);
  });
});

test("scanResult stores the tab scan and getScan returns it", async () => {
  await withEnvironment({}, async () => {
    const scanned = [CONTRACT_ID];
    const stored = await handleMessage(
      {
        type: MESSAGE.scanResult,
        contractIds: scanned,
        url: "https://stellar.expert/x",
      },
      { tab: { id: 7, url: "https://stellar.expert/x" } }
    );
    assert.deepEqual(stored, { ok: true });

    const read = await handleMessage({ type: MESSAGE.getScan, tabId: 7 }, {});
    assert.equal(read.ok, true);
    assert.deepEqual(read.scan.contractIds, scanned);

    const missing = await handleMessage(
      { type: MESSAGE.getScan, tabId: 99 },
      {}
    );
    assert.deepEqual(missing.scan, { contractIds: [], url: "" });
  });
});

test("saveSettings and getSettings round-trip without leaking the key to sync", async () => {
  await withEnvironment({}, async ({ browser }) => {
    await handleMessage(
      {
        type: MESSAGE.saveSettings,
        patch: { apiKey: "sl_secret", network: "testnet" },
      },
      {}
    );
    const response = await handleMessage({ type: MESSAGE.getSettings }, {});
    assert.equal(response.settings.apiKey, "sl_secret");
    assert.equal(response.settings.network, "testnet");
    for (const value of browser.sync.values()) {
      assert.notEqual(value, "sl_secret");
    }
  });
});

test("testConnection reports latency when the API answers", async () => {
  await withEnvironment({}, async () => {
    const response = await handleMessage({ type: MESSAGE.testConnection }, {});
    assert.equal(response.ok, true);
    assert.equal(response.apiBaseUrl, API_BASE);
    assert.equal(response.status, "ok");
    assert.equal(typeof response.latencyMs, "number");
  });
});

test("testConnection surfaces an unreachable API", async () => {
  await withEnvironment(
    { api: () => jsonResponse(503, { error: "down" }) },
    async () => {
      const response = await handleMessage(
        { type: MESSAGE.testConnection },
        {}
      );
      assert.equal(response.ok, false);
      assert.match(response.error, /Sorolens API error/);
    }
  );
});

test("status cache is partitioned by network and API base URL", async () => {
  const byScope = {
    "api.sorolens.xyz:mainnet": { tracked: true, inWatchlist: true },
    "api.sorolens.xyz:testnet": { tracked: false, inWatchlist: false },
    "staging.sorolens.example:testnet": { tracked: true, inWatchlist: false },
  };
  let activeScope = "api.sorolens.xyz:mainnet";

  await withEnvironment(
    {
      settings: { network: "mainnet", apiBaseUrl: API_BASE },
      api: (request) => {
        const expected = byScope[`${request.url.host}:${activeScope.split(":")[1]}`];
        if (request.method === "GET" && request.url.pathname === CONTRACT_PATH) {
          return expected.tracked
            ? jsonResponse(200, { id: CONTRACT_ID, status: "active" })
            : jsonResponse(404, { error: "not found" });
        }
        if (request.method === "GET" && request.url.pathname === STATUS_PATH) {
          return jsonResponse(200, { in_watchlist: expected.inWatchlist });
        }
        return jsonResponse(500, { error: "unhandled" });
      },
    },
    async ({ fetchStub }) => {
      const mainnetFirst = await handleMessage(
        { type: MESSAGE.status, contractId: CONTRACT_ID },
        {}
      );
      assert.equal(mainnetFirst.ok, true);
      assert.equal(mainnetFirst.status.tracked, true);
      assert.equal(mainnetFirst.status.inWatchlist, true);
      assert.equal(mainnetFirst.status.network, "mainnet");
      const callsAfterMainnet = fetchStub.calls.length;

      // Switching to testnet must miss mainnet cache and fetch testnet status.
      activeScope = "api.sorolens.xyz:testnet";
      await handleMessage(
        { type: MESSAGE.saveSettings, patch: { network: "testnet" } },
        {}
      );
      const testnetFirst = await handleMessage(
        { type: MESSAGE.status, contractId: CONTRACT_ID },
        {}
      );
      assert.equal(testnetFirst.ok, true);
      assert.equal(testnetFirst.status.tracked, false);
      assert.equal(testnetFirst.status.inWatchlist, false);
      assert.equal(testnetFirst.status.network, "testnet");
      assert.ok(fetchStub.calls.length > callsAfterMainnet);
      const callsAfterTestnet = fetchStub.calls.length;

      // Switching API base on the same network must also be partitioned.
      await handleMessage(
        {
          type: MESSAGE.saveSettings,
          patch: { apiBaseUrl: "https://staging.sorolens.example" },
        },
        {}
      );
      const stagingRes = await handleMessage(
        { type: MESSAGE.status, contractId: CONTRACT_ID },
        {}
      );
      assert.equal(stagingRes.ok, true);
      assert.equal(stagingRes.status.tracked, true);
      assert.equal(stagingRes.status.inWatchlist, false);
      assert.equal(stagingRes.status.apiBaseUrl, "https://staging.sorolens.example");
      const callsAfterStaging = fetchStub.calls.length;
      assert.ok(callsAfterStaging > callsAfterTestnet);

      // Switching back to mainnet serves mainnet's cached entry without refetching.
      await handleMessage(
        {
          type: MESSAGE.saveSettings,
          patch: { network: "mainnet", apiBaseUrl: API_BASE },
        },
        {}
      );
      const mainnetCached = await handleMessage(
        { type: MESSAGE.status, contractId: CONTRACT_ID },
        {}
      );
      assert.equal(mainnetCached.status.tracked, true);
      assert.equal(mainnetCached.status.inWatchlist, true);
      assert.equal(fetchStub.calls.length, callsAfterStaging);

      // And testnet still retains its own independent cached entry.
      await handleMessage(
        { type: MESSAGE.saveSettings, patch: { network: "testnet" } },
        {}
      );
      const testnetCached = await handleMessage(
        { type: MESSAGE.status, contractId: CONTRACT_ID },
        {}
      );
      assert.equal(testnetCached.status.tracked, false);
      assert.equal(testnetCached.status.inWatchlist, false);
      assert.equal(fetchStub.calls.length, callsAfterStaging);
    }
  );
});

test("slow response from an earlier network cannot overwrite a subsequent network", async () => {
  let releaseMainnetContract;
  const mainnetContractGate = new Promise((resolve) => {
    releaseMainnetContract = resolve;
  });
  let releaseMainnetWatchlist;
  const mainnetWatchlistGate = new Promise((resolve) => {
    releaseMainnetWatchlist = resolve;
  });

  let callMode = "mainnet-slow";
  await withEnvironment(
    {
      settings: { network: "mainnet", apiBaseUrl: API_BASE },
      api: async (request) => {
        if (callMode === "mainnet-slow") {
          if (request.url.pathname === CONTRACT_PATH) {
            await mainnetContractGate;
            return jsonResponse(200, { id: CONTRACT_ID, status: "active" });
          }
          if (request.url.pathname === STATUS_PATH) {
            await mainnetWatchlistGate;
            return jsonResponse(200, { in_watchlist: true });
          }
        }
        if (request.url.pathname === CONTRACT_PATH) {
          return jsonResponse(404, { error: "not found" });
        }
        if (request.url.pathname === STATUS_PATH) {
          return jsonResponse(200, { in_watchlist: false });
        }
        return jsonResponse(500, { error: "unhandled" });
      },
    },
    async ({ fetchStub }) => {
      const slowMainnetPromise = handleMessage(
        { type: MESSAGE.status, contractId: CONTRACT_ID },
        {}
      );
      // Let the slow mainnet request get into flight.
      await Promise.resolve();
      await Promise.resolve();

      // Switch to testnet while mainnet is still pending.
      callMode = "testnet-fast";
      await handleMessage(
        { type: MESSAGE.saveSettings, patch: { network: "testnet" } },
        {}
      );

      const fastTestnetResult = await handleMessage(
        { type: MESSAGE.status, contractId: CONTRACT_ID },
        {}
      );
      assert.equal(fastTestnetResult.ok, true);
      assert.equal(fastTestnetResult.status.tracked, false);
      assert.equal(fastTestnetResult.status.inWatchlist, false);
      assert.equal(fastTestnetResult.status.network, "testnet");

      // Now finish the slow mainnet request; its obsolete result must be ignored.
      releaseMainnetContract();
      releaseMainnetWatchlist();
      const slowMainnetResult = await slowMainnetPromise;
      assert.equal(slowMainnetResult.ok, false);
      assert.equal(slowMainnetResult.stale, true);

      // Testnet must still serve its own status from cache, uncorrupted.
      const callsBeforeVerify = fetchStub.calls.length;
      const testnetAfter = await handleMessage(
        { type: MESSAGE.status, contractId: CONTRACT_ID },
        {}
      );
      assert.equal(testnetAfter.ok, true);
      assert.equal(testnetAfter.status.tracked, false);
      assert.equal(testnetAfter.status.inWatchlist, false);
      assert.equal(fetchStub.calls.length, callsBeforeVerify);
    }
  );
});
