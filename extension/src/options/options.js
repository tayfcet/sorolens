// Options page: API key, identity, API base URL and inline-button preferences.

import { shouldNotify } from "../background/alerts.js";
import {
  queryTabs,
  requestHostPermission,
  sendRuntimeMessage,
  sendTabMessage,
} from "../shared/browser.js";
import {
  ALERT_SEVERITIES,
  CONTRACT_ID_HINT,
  NETWORKS,
} from "../shared/constants.js";
import { MESSAGE } from "../shared/messages.js";
import { baseUrlToOriginPattern } from "../shared/storage.js";

/**
 * Deterministic synthetic alerts used solely for the offline notification
 * preview on the options page (never sent to `chrome.notifications`).
 */
export const SAMPLE_ALERTS = Object.freeze([
  {
    id: "sample-critical",
    severity: "Critical",
    title: "Admin key rotated",
    message: "Contract admin permissions were modified unexpectedly.",
    contract_id: CONTRACT_ID_HINT,
  },
  {
    id: "sample-warning",
    severity: "Warning",
    title: "Balance drop detected",
    message: "Watched vault balance fell by more than 40% in one ledger.",
    contract_id: CONTRACT_ID_HINT,
  },
  {
    id: "sample-info",
    severity: "Info",
    title: "Contract WASM updated",
    message: "Contract bytecode hash changed during scheduled upgrade.",
    contract_id: CONTRACT_ID_HINT,
  },
]);

/**
 * Evaluates which synthetic sample alerts match the unsaved notification
 * settings using the background worker's real `shouldNotify` rule.
 *
 * @param {{ notificationsEnabled?: boolean, notifySeverities?: string[] }} settings
 * @param {readonly Record<string, any>[]} [samples]
 */
export function previewSampleAlerts(settings, samples = SAMPLE_ALERTS) {
  return samples.filter((alert) => shouldNotify(alert, settings));
}

/**
 * Wires up the options page DOM and returns a controller for testing.
 * @param {Document} doc
 */
export function createOptionsController(doc = document) {
  const el = {
    form: doc.getElementById("settings-form"),
    apiKey: doc.getElementById("api-key"),
    revealKey: doc.getElementById("reveal-key"),
    userId: doc.getElementById("user-id"),
    apiBaseUrl: doc.getElementById("api-base-url"),
    network: doc.getElementById("network"),
    trackWatchlist: doc.getElementById("track-watchlist"),
    showInlineButtons: doc.getElementById("show-inline-buttons"),
    notificationsEnabled: doc.getElementById("notifications-enabled"),
    notifySeverities: {
      Critical: doc.getElementById("notify-critical"),
      Warning: doc.getElementById("notify-warning"),
      Info: doc.getElementById("notify-info"),
    },
    previewContainer: doc.getElementById("notification-preview"),
    previewSummary: doc.getElementById("preview-summary"),
    previewList: doc.getElementById("preview-list"),
    previewEmpty: doc.getElementById("preview-empty"),
    saveButton: doc.getElementById("save-button"),
    cancelButton: doc.getElementById("cancel-button"),
    testButton: doc.getElementById("test-button"),
    clearKeyButton: doc.getElementById("clear-key-button"),
    notice: doc.getElementById("notice"),
  };

  /** @type {import("../shared/storage.js").SorolensSettings | null} */
  let storedSettings = null;

  /** @param {string} message @param {"ok" | "error" | "info"} tone */
  function setNotice(message, tone = "info") {
    if (!message) {
      el.notice.hidden = true;
      el.notice.textContent = "";
      return;
    }
    el.notice.hidden = false;
    el.notice.textContent = message;
    el.notice.dataset.tone = tone;
  }

  function populateNetworks() {
    el.network.textContent = "";
    for (const network of NETWORKS) {
      const option = doc.createElement("option");
      option.value = network;
      option.textContent = network;
      el.network.append(option);
    }
  }

  /** @returns {string[]} the checked severities, in API order. */
  function checkedSeverities() {
    return ALERT_SEVERITIES.filter(
      (severity) => el.notifySeverities[severity].checked
    );
  }

  /** Reads the live (possibly unsaved) notification controls for previewing. */
  function readDraftNotificationSettings() {
    return {
      notificationsEnabled: Boolean(el.notificationsEnabled.checked),
      notifySeverities: checkedSeverities(),
    };
  }

  /** Renders the offline sample alert preview for the current unsaved toggles. */
  function renderPreview() {
    if (!el.previewList || !el.previewEmpty || !el.previewSummary) return [];
    const draft = readDraftNotificationSettings();
    const matches = previewSampleAlerts(draft);

    if (el.previewContainer) {
      el.previewContainer.dataset.enabled = String(draft.notificationsEnabled);
    }

    el.previewList.textContent = "";
    if (!draft.notificationsEnabled) {
      el.previewSummary.textContent = `Notifications disabled (0 of ${SAMPLE_ALERTS.length} shown)`;
      el.previewList.hidden = true;
      el.previewEmpty.hidden = false;
      el.previewEmpty.textContent =
        "Notifications are disabled — all sample alerts are hidden.";
      return matches;
    }

    el.previewSummary.textContent = `${matches.length} of ${SAMPLE_ALERTS.length} sample alerts match`;
    if (matches.length === 0) {
      el.previewList.hidden = true;
      el.previewEmpty.hidden = false;
      el.previewEmpty.textContent =
        "No severities selected — sample alerts are hidden.";
      return matches;
    }

    el.previewList.hidden = false;
    el.previewEmpty.hidden = true;
    for (const sample of matches) {
      const item = doc.createElement("li");
      item.className = "preview-item";
      item.dataset.severity = sample.severity;

      const badge = doc.createElement("span");
      badge.className = "preview-badge";
      badge.dataset.severity = sample.severity;
      badge.textContent = sample.severity;

      const title = doc.createElement("strong");
      title.textContent = sample.title;

      const message = doc.createElement("span");
      message.className = "preview-message";
      message.textContent = sample.message;

      item.append(badge, title, message);
      el.previewList.append(item);
    }
    return matches;
  }

  /** @param {import("../shared/storage.js").SorolensSettings} value */
  function fillForm(value) {
    el.apiKey.value = value.apiKey;
    el.revealKey.checked = false;
    el.apiKey.type = "password";
    el.userId.value = value.userId;
    el.apiBaseUrl.value = value.apiBaseUrl;
    el.network.value = NETWORKS.includes(value.network)
      ? value.network
      : NETWORKS[0];
    el.trackWatchlist.checked = value.trackWatchlist;
    el.showInlineButtons.checked = value.showInlineButtons;
    el.notificationsEnabled.checked = value.notificationsEnabled !== false;
    const selected = new Set(value.notifySeverities || []);
    for (const severity of ALERT_SEVERITIES) {
      el.notifySeverities[severity].checked = selected.has(severity);
    }
    renderPreview();
  }

  async function load() {
    const response = await sendRuntimeMessage({ type: MESSAGE.getSettings });
    if (!response || !response.ok) {
      setNotice("Could not read the stored settings.", "error");
      return null;
    }
    storedSettings = response.settings;
    fillForm(response.settings);
    return response.settings;
  }

  /** Asks every supported tab to re-run its scan after a settings change. */
  async function rescanSupportedTabs() {
    try {
      const tabs = await queryTabs({});
      await Promise.all(
        tabs
          .filter((tab) => typeof tab.id === "number")
          .map((tab) =>
            sendTabMessage(tab.id, { type: MESSAGE.rescan }).catch(
              () => undefined
            )
          )
      );
    } catch {
      // Tabs that are not running the content script simply do not answer.
    }
  }

  async function onSave(event) {
    event.preventDefault();
    el.saveButton.disabled = true;
    setNotice("");

    const apiBaseUrl = el.apiBaseUrl.value.trim();
    const origin = baseUrlToOriginPattern(apiBaseUrl);
    if (!origin) {
      el.saveButton.disabled = false;
      setNotice("The API base URL must be a valid http(s) URL.", "error");
      return;
    }

    // Ask for host access while the click gesture is still valid.
    const granted = await requestHostPermission(origin);
    if (!granted) {
      el.saveButton.disabled = false;
      setNotice(`Browser access to ${origin} was not granted.`, "error");
      return;
    }

    const response = await sendRuntimeMessage({
      type: MESSAGE.saveSettings,
      patch: {
        apiKey: el.apiKey.value,
        userId: el.userId.value,
        apiBaseUrl,
        network: el.network.value,
        trackWatchlist: el.trackWatchlist.checked,
        showInlineButtons: el.showInlineButtons.checked,
        notificationsEnabled: el.notificationsEnabled.checked,
        notifySeverities: checkedSeverities(),
      },
    });
    el.saveButton.disabled = false;
    if (!response || !response.ok) {
      setNotice("Saving the settings failed.", "error");
      return;
    }
    storedSettings = response.settings;
    fillForm(response.settings);
    setNotice("Settings saved.", "ok");
    void rescanSupportedTabs();
  }

  async function onCancel() {
    if (storedSettings) {
      fillForm(storedSettings);
    } else {
      await load();
    }
    setNotice("Unsaved changes discarded.", "info");
  }

  async function onTest() {
    el.testButton.disabled = true;
    setNotice("Contacting the Sorolens API…");
    const response = await sendRuntimeMessage({ type: MESSAGE.testConnection });
    el.testButton.disabled = false;
    if (!response || !response.ok) {
      setNotice(
        (response && response.error) || "Connection test failed.",
        "error"
      );
      return;
    }
    const keyState = response.hasApiKey
      ? "with an API key"
      : "without an API key";
    setNotice(
      `Connected to ${response.apiBaseUrl} in ${response.latencyMs} ms ${keyState}.`,
      "ok"
    );
  }

  async function onClearKey() {
    el.clearKeyButton.disabled = true;
    const response = await sendRuntimeMessage({
      type: MESSAGE.saveSettings,
      patch: { apiKey: "" },
    });
    el.clearKeyButton.disabled = false;
    if (!response || !response.ok) {
      setNotice("Could not clear the API key.", "error");
      return;
    }
    storedSettings = response.settings;
    fillForm(response.settings);
    setNotice("API key removed from this device.", "ok");
  }

  el.revealKey.addEventListener("change", () => {
    el.apiKey.type = el.revealKey.checked ? "text" : "password";
  });
  el.notificationsEnabled.addEventListener("change", renderPreview);
  for (const severity of ALERT_SEVERITIES) {
    el.notifySeverities[severity].addEventListener("change", renderPreview);
  }
  el.form.addEventListener("submit", (event) => void onSave(event));
  if (el.cancelButton) {
    el.cancelButton.addEventListener("click", () => void onCancel());
  }
  el.testButton.addEventListener("click", () => void onTest());
  el.clearKeyButton.addEventListener("click", () => void onClearKey());

  populateNetworks();

  return {
    el,
    load,
    onSave,
    onCancel,
    onTest,
    onClearKey,
    renderPreview,
    readDraftNotificationSettings,
  };
}

if (
  typeof document !== "undefined" &&
  (typeof globalThis.browser !== "undefined" ||
    typeof globalThis.chrome !== "undefined") &&
  document.getElementById("settings-form")
) {
  const controller = createOptionsController(document);
  void controller.load();
}
