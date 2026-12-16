import test from "node:test";
import assert from "node:assert/strict";

import { MESSAGE } from "../src/shared/messages.js";
import {
  TRACK_CONCURRENCY,
  createPopupController,
  processBounded,
} from "../src/popup/popup.js";
import {
  CONTRACT_ID,
  OTHER_CONTRACT_ID,
  installFakeBrowser,
} from "./fixtures.mjs";

const ID_ALREADY = CONTRACT_ID;
const ID_SUCCEEDS = OTHER_CONTRACT_ID;
const ID_FAILS = "C" + "C".repeat(55);
const ID_UNSELECTED = "C" + "D".repeat(55);

class FakePopupElement {
  constructor(tagName, id = "") {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.type = "";
    this.value = "";
    this.title = "";
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.className = "";
    this.dataset = {};
    this.attributes = new Map();
    this.children = [];
    this._textContent = "";
    this._listeners = new Map();
  }

  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((child) => child.textContent).join("");
  }

  set textContent(value) {
    this._textContent = String(value);
    this.children = [];
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  append(...nodes) {
    for (const node of nodes) {
      this.children.push(node);
    }
  }

  addEventListener(event, handler) {
    if (!this._listeners.has(event)) this._listeners.set(event, []);
    this._listeners.get(event).push(handler);
  }

  dispatchEvent(event) {
    const type = typeof event === "string" ? event : event.type;
    const evt = typeof event === "string" ? { type } : event;
    for (const handler of this._listeners.get(type) || []) {
      handler(evt);
    }
  }
}

function createPopupDocument() {
  const ids = [
    "connection-dot",
    "detected-panel",
    "detected-list",
    "select-all-button",
    "clear-selection-button",
    "selection-count",
    "track-selected-button",
    "retry-failed-button",
    "batch-summary",
    "empty-state",
    "manual-form",
    "manual-input",
    "manual-hint",
    "notice",
    "meta",
    "refresh-button",
    "options-button",
  ];
  const elements = new Map(
    ids.map((id) => [
      id,
      new FakePopupElement(
        id === "detected-list" ? "ul" : id === "manual-form" ? "form" : "div",
        id
      ),
    ])
  );
  return {
    getElementById(id) {
      return elements.get(id) || null;
    },
    createElement(tag) {
      return new FakePopupElement(tag);
    },
  };
}

test("processBounded limits concurrent in-flight workers", async () => {
  let active = 0;
  let maxActive = 0;
  const items = ["a", "b", "c", "d", "e", "f"];
  const results = await processBounded(items, 2, async (item) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    return item.toUpperCase();
  });

  assert.equal(maxActive, 2);
  assert.deepEqual(results, ["A", "B", "C", "D", "E", "F"]);
});

test("selective batch tracking skips unselected/already-tracked rows, reports per-row outcomes, and retries only failures", async () => {
  const browser = installFakeBrowser();
  const doc = createPopupDocument();

  const detectedIds = [ID_ALREADY, ID_SUCCEEDS, ID_FAILS, ID_UNSELECTED];
  const trackCalls = [];
  let shouldFailThird = true;
  let activeTracks = 0;
  let maxConcurrentTracks = 0;

  globalThis.chrome.tabs.query = (_query, callback) => {
    callback([{ id: 1, url: "https://stellar.expert/explorer/public" }]);
    return undefined;
  };
  globalThis.chrome.tabs.sendMessage = (_tabId, message, callback) => {
    if (message.type === MESSAGE.getDetected) {
      callback({ contractIds: detectedIds });
      return undefined;
    }
    callback(undefined);
    return undefined;
  };
  globalThis.chrome.runtime.sendMessage = (message, callback) => {
    if (message.type === MESSAGE.getSettings) {
      callback({
        ok: true,
        settings: {
          apiKey: "sl_test_key",
          apiBaseUrl: "https://api.sorolens.xyz",
          network: "mainnet",
          trackWatchlist: true,
        },
      });
      return undefined;
    }
    if (message.type === MESSAGE.statusBatch) {
      callback({
        ok: true,
        statuses: message.contractIds.map((contractId) => ({
          contractId,
          tracked: contractId === ID_ALREADY,
          inWatchlist: contractId === ID_ALREADY,
        })),
      });
      return undefined;
    }
    if (message.type === MESSAGE.track) {
      trackCalls.push(message.contractId);
      activeTracks += 1;
      maxConcurrentTracks = Math.max(maxConcurrentTracks, activeTracks);
      setTimeout(() => {
        activeTracks -= 1;
        if (message.contractId === ID_FAILS && shouldFailThird) {
          callback({ ok: false, error: "Temporary API failure" });
          return;
        }
        callback({
          ok: true,
          outcome: {
            contractId: message.contractId,
            registered: true,
            inWatchlist: true,
            warnings: [],
          },
          status: {
            contractId: message.contractId,
            tracked: true,
            inWatchlist: true,
          },
        });
      }, 5);
      return undefined;
    }
    callback({ ok: true });
    return undefined;
  };

  try {
    const controller = createPopupController(doc);
    await controller.refresh();

    assert.equal(controller.el.detectedList.children.length, 4);
    assert.equal(controller.el.trackSelectedButton.disabled, true);
    assert.equal(controller.el.retryFailedButton.hidden, true);

    // Explicitly select ID_ALREADY, ID_SUCCEEDS, and ID_FAILS (leave ID_UNSELECTED unchecked).
    for (const row of controller.el.detectedList.children) {
      const checkbox = row.children[0];
      if (row.dataset.contractId !== ID_UNSELECTED) {
        checkbox.checked = true;
        checkbox.dispatchEvent("change");
      }
    }
    assert.equal(controller.el.selectionCount.textContent, "3 selected");
    assert.equal(controller.el.trackSelectedButton.disabled, false);

    // Mixed run: already-tracked + success + failure.
    const firstResults = await controller.trackSelected();
    assert.deepEqual(trackCalls, [ID_SUCCEEDS, ID_FAILS]);
    assert.ok(maxConcurrentTracks <= TRACK_CONCURRENCY);
    assert.deepEqual(
      firstResults.map((item) => ({
        contractId: item.contractId,
        status: item.status,
      })),
      [
        { contractId: ID_ALREADY, status: "already-tracked" },
        { contractId: ID_SUCCEEDS, status: "tracked" },
        { contractId: ID_FAILS, status: "failed" },
      ]
    );

    // Verify per-row DOM outcomes and row states remain intact.
    assert.equal(controller.rows().get(ID_ALREADY).inWatchlist, true);
    assert.equal(controller.rows().get(ID_SUCCEEDS).inWatchlist, true);
    assert.equal(controller.rows().get(ID_FAILS).inWatchlist, false);
    assert.equal(controller.rows().get(ID_UNSELECTED).inWatchlist, false);
    assert.equal(controller.rowOutcomes.has(ID_UNSELECTED), false);
    assert.equal(controller.el.retryFailedButton.hidden, false);
    assert.equal(controller.el.retryFailedButton.disabled, false);

    // Retry must re-run ONLY the failed selection and keep successful rows intact.
    trackCalls.length = 0;
    shouldFailThird = false;
    const retryResults = await controller.retryFailed();

    assert.deepEqual(trackCalls, [ID_FAILS]);
    assert.deepEqual(
      retryResults.map((item) => ({
        contractId: item.contractId,
        status: item.status,
      })),
      [{ contractId: ID_FAILS, status: "tracked" }]
    );

    // All previously successful/already-tracked rows remain intact; retry button hides.
    assert.equal(controller.rowOutcomes.get(ID_ALREADY).status, "already-tracked");
    assert.equal(controller.rowOutcomes.get(ID_SUCCEEDS).status, "tracked");
    assert.equal(controller.rowOutcomes.get(ID_FAILS).status, "tracked");
    assert.equal(controller.rows().get(ID_FAILS).inWatchlist, true);
    assert.equal(controller.rows().get(ID_UNSELECTED).inWatchlist, false);
    assert.equal(controller.el.retryFailedButton.hidden, true);
  } finally {
    browser.restore();
  }
});
