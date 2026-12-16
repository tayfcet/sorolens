import test from "node:test";
import assert from "node:assert/strict";

import { MESSAGE } from "../src/shared/messages.js";
import { getSettings, saveSettings } from "../src/shared/storage.js";
import { __test__ as swTest } from "../src/background/service-worker.js";
import {
  SAMPLE_ALERTS,
  createOptionsController,
  previewSampleAlerts,
} from "../src/options/options.js";
import { installFakeBrowser } from "./fixtures.mjs";

class FakeOptionElement {
  constructor(tagName, id = "") {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.value = "";
    this.type = "";
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.className = "";
    this.dataset = {};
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

  click() {
    this.dispatchEvent("click");
  }
}

function createOptionsDocument() {
  const ids = [
    "settings-form",
    "api-key",
    "reveal-key",
    "user-id",
    "api-base-url",
    "network",
    "track-watchlist",
    "show-inline-buttons",
    "notifications-enabled",
    "notify-critical",
    "notify-warning",
    "notify-info",
    "notification-preview",
    "preview-summary",
    "preview-list",
    "preview-empty",
    "save-button",
    "cancel-button",
    "test-button",
    "clear-key-button",
    "notice",
  ];
  const elements = new Map(
    ids.map((id) => [
      id,
      new FakeOptionElement(
        id === "preview-list" ? "ul" : id === "settings-form" ? "form" : "input",
        id
      ),
    ])
  );
  return {
    getElementById(id) {
      return elements.get(id) || null;
    },
    createElement(tag) {
      return new FakeOptionElement(tag);
    },
  };
}

test("previewSampleAlerts evaluates synthetic Critical, Warning, and Info samples offline", () => {
  assert.deepEqual(
    SAMPLE_ALERTS.map((sample) => sample.severity),
    ["Critical", "Warning", "Info"]
  );

  assert.deepEqual(
    previewSampleAlerts({
      notificationsEnabled: true,
      notifySeverities: ["Critical", "Warning"],
    }).map((item) => item.severity),
    ["Critical", "Warning"]
  );

  assert.deepEqual(
    previewSampleAlerts({
      notificationsEnabled: true,
      notifySeverities: ["Info"],
    }).map((item) => item.severity),
    ["Info"]
  );

  assert.deepEqual(
    previewSampleAlerts({
      notificationsEnabled: false,
      notifySeverities: ["Critical", "Warning", "Info"],
    }),
    []
  );
});

test("options preview updates immediately on unsaved toggles, hides all on disable, and cancel leaves stored settings intact", async () => {
  const browser = installFakeBrowser();
  const doc = createOptionsDocument();
  const notificationsCreated = [];
  const runtimeMessages = [];

  globalThis.chrome.notifications = {
    create: (...args) => {
      notificationsCreated.push(args);
      return Promise.resolve("never");
    },
  };
  globalThis.chrome.runtime.sendMessage = (message, callback) => {
    runtimeMessages.push(message);
    swTest.handleMessage(message, {}).then(callback);
    return undefined;
  };

  try {
    await saveSettings({
      network: "testnet",
      notificationsEnabled: true,
      notifySeverities: ["Critical", "Warning"],
    });
    const storedBefore = await getSettings();

    const controller = createOptionsController(doc);
    await controller.load();

    // Initial preview matches stored Critical + Warning.
    assert.deepEqual(
      controller.el.previewList.children.map((item) => item.dataset.severity),
      ["Critical", "Warning"]
    );
    assert.equal(controller.el.previewList.hidden, false);
    assert.equal(controller.el.previewEmpty.hidden, true);

    // Unsaved toggle: enable Info, disable Warning -> preview updates immediately.
    controller.el.notifySeverities.Info.checked = true;
    controller.el.notifySeverities.Info.dispatchEvent("change");
    assert.deepEqual(
      controller.el.previewList.children.map((item) => item.dataset.severity),
      ["Critical", "Warning", "Info"]
    );

    controller.el.notifySeverities.Warning.checked = false;
    controller.el.notifySeverities.Warning.dispatchEvent("change");
    assert.deepEqual(
      controller.el.previewList.children.map((item) => item.dataset.severity),
      ["Critical", "Info"]
    );

    // Disabling notifications hides all matches immediately.
    controller.el.notificationsEnabled.checked = false;
    controller.el.notificationsEnabled.dispatchEvent("change");
    assert.equal(controller.el.previewList.children.length, 0);
    assert.equal(controller.el.previewList.hidden, true);
    assert.equal(controller.el.previewEmpty.hidden, false);

    // Also modify another unsaved field to confirm cancel restores everything.
    controller.el.network.value = "futurenet";

    // Cancel discards unsaved edits, restores preview, and never saves.
    controller.el.cancelButton.click();
    assert.equal(controller.el.notificationsEnabled.checked, true);
    assert.equal(controller.el.notifySeverities.Critical.checked, true);
    assert.equal(controller.el.notifySeverities.Warning.checked, true);
    assert.equal(controller.el.notifySeverities.Info.checked, false);
    assert.equal(controller.el.network.value, "testnet");
    assert.deepEqual(
      controller.el.previewList.children.map((item) => item.dataset.severity),
      ["Critical", "Warning"]
    );
    assert.equal(controller.el.previewList.hidden, false);

    assert.deepEqual(await getSettings(), storedBefore);
    assert.equal(
      runtimeMessages.some((msg) => msg.type === MESSAGE.saveSettings),
      false,
      "previewing and cancelling must not persist settings"
    );
    assert.equal(
      notificationsCreated.length,
      0,
      "preview must never fire live browser notifications"
    );
  } finally {
    browser.restore();
  }
});
