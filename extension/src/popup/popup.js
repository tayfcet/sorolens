// Popup: shows the tracking status of the contracts on the active tab and
// offers selective batch tracking (plus a manual paste box for anywhere else).

import {
  normalizeContractId,
  shortenContractId,
} from "../shared/contract-id.js";
import {
  getActiveTab,
  openOptionsPage,
  sendRuntimeMessage,
  sendTabMessage,
} from "../shared/browser.js";
import { MESSAGE, maskApiKey } from "../shared/messages.js";

/** Maximum concurrent `MESSAGE.track` requests sent from a batch run. */
export const TRACK_CONCURRENCY = 3;

/**
 * Processes `items` with at most `concurrency` active workers at a time.
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
export async function processBounded(items, concurrency, worker) {
  const results = new Array(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;

  async function runWorker() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

/**
 * Wires up the popup DOM and returns a controller for testing.
 * @param {Document} doc
 * @param {{ concurrency?: number }} [options]
 */
export function createPopupController(doc = document, options = {}) {
  const concurrency = Math.max(
    1,
    Number(options.concurrency) || TRACK_CONCURRENCY
  );

  const el = {
    connectionDot: doc.getElementById("connection-dot"),
    detectedPanel: doc.getElementById("detected-panel"),
    detectedList: doc.getElementById("detected-list"),
    selectAllButton: doc.getElementById("select-all-button"),
    clearSelectionButton: doc.getElementById("clear-selection-button"),
    selectionCount: doc.getElementById("selection-count"),
    trackSelectedButton: doc.getElementById("track-selected-button"),
    retryFailedButton: doc.getElementById("retry-failed-button"),
    batchSummary: doc.getElementById("batch-summary"),
    emptyState: doc.getElementById("empty-state"),
    manualForm: doc.getElementById("manual-form"),
    manualInput: doc.getElementById("manual-input"),
    manualHint: doc.getElementById("manual-hint"),
    notice: doc.getElementById("notice"),
    meta: doc.getElementById("meta"),
    refreshButton: doc.getElementById("refresh-button"),
    optionsButton: doc.getElementById("options-button"),
  };

  /** @type {import("../shared/storage.js").SorolensSettings | null} */
  let settings = null;
  /** contractId -> TrackingStatus */
  let rows = new Map();
  /** Explicitly selected contract IDs for batch tracking. */
  const selectedIds = new Set();
  /**
   * Per-ID outcomes from the latest batch/retry run.
   * @type {Map<string, { status: "pending" | "already-tracked" | "tracked" | "failed", message: string }>}
   */
  const rowOutcomes = new Map();
  let busy = false;

  /** Shows a message under the panels; `tone="info"` for non-errors. */
  function setNotice(message, tone = "error") {
    if (!message) {
      el.notice.hidden = true;
      el.notice.textContent = "";
      return;
    }
    el.notice.hidden = false;
    el.notice.textContent = message;
    el.notice.dataset.tone = tone;
  }

  function setConnection(state) {
    el.connectionDot.dataset.state = state;
    if (state === "ok") {
      el.connectionDot.title = "Connected to the Sorolens API";
    } else if (state === "error") {
      el.connectionDot.title = "Sorolens API unreachable";
    } else {
      el.connectionDot.title = "Checking API connection…";
    }
  }

  /** Renders the meta line: API host, network and whether a key is stored. */
  function renderMeta() {
    if (!settings) {
      el.meta.textContent = "";
      return;
    }
    const host = settings.apiBaseUrl.replace(/^https?:\/\//, "");
    const key = settings.apiKey
      ? `key ${maskApiKey(settings.apiKey)}`
      : "no API key";
    el.meta.textContent = `${host} · ${settings.network} · ${key}`;
  }

  /** @param {import("../shared/api.js").TrackingStatus} status */
  function rowBadge(status) {
    const badge = doc.createElement("span");
    badge.className = "badge";
    if (status.error) {
      badge.dataset.state = "error";
      badge.textContent = "Error";
      badge.title = status.error;
    } else if (status.inWatchlist) {
      badge.dataset.state = "watched";
      badge.textContent = "Tracked";
    } else if (status.tracked) {
      badge.dataset.state = "indexed";
      badge.textContent = "Indexed";
      badge.title = "Indexed on Sorolens, not on your watchlist";
    } else {
      badge.textContent = "New";
    }
    return badge;
  }

  function selectedInRows() {
    return [...rows.keys()].filter((id) => selectedIds.has(id));
  }

  function failedSelections() {
    return [...rows.keys()].filter((id) => {
      const outcome = rowOutcomes.get(id);
      return selectedIds.has(id) && outcome && outcome.status === "failed";
    });
  }

  function updateBatchControls() {
    const selectedCount = selectedInRows().length;
    const failedCount = failedSelections().length;

    if (el.selectionCount) {
      el.selectionCount.textContent = `${selectedCount} selected`;
    }
    if (el.trackSelectedButton) {
      el.trackSelectedButton.disabled = busy || selectedCount === 0;
    }
    if (el.selectAllButton) {
      el.selectAllButton.disabled = busy || rows.size === 0;
    }
    if (el.clearSelectionButton) {
      el.clearSelectionButton.disabled = busy || selectedCount === 0;
    }
    if (el.retryFailedButton) {
      el.retryFailedButton.hidden = failedCount === 0;
      el.retryFailedButton.disabled = busy || failedCount === 0;
    }
    if (el.batchSummary) {
      const counts = { tracked: 0, alreadyTracked: 0, failed: 0, pending: 0 };
      for (const id of rows.keys()) {
        const outcome = rowOutcomes.get(id);
        if (!outcome) continue;
        if (outcome.status === "tracked") counts.tracked += 1;
        else if (outcome.status === "already-tracked") {
          counts.alreadyTracked += 1;
        } else if (outcome.status === "failed") counts.failed += 1;
        else if (outcome.status === "pending") counts.pending += 1;
      }
      const parts = [];
      if (counts.tracked > 0) parts.push(`${counts.tracked} tracked`);
      if (counts.alreadyTracked > 0) {
        parts.push(`${counts.alreadyTracked} already tracked`);
      }
      if (counts.failed > 0) parts.push(`${counts.failed} failed`);
      if (counts.pending > 0) parts.push(`${counts.pending} pending`);

      if (parts.length === 0) {
        el.batchSummary.hidden = true;
        el.batchSummary.textContent = "";
      } else {
        el.batchSummary.hidden = false;
        el.batchSummary.textContent = parts.join(" · ");
      }
    }
  }

  /**
   * @param {string} contractId
   * @param {import("../shared/api.js").TrackingStatus} status
   */
  function rowElement(contractId, status) {
    const row = doc.createElement("li");
    row.className = "row";
    row.dataset.contractId = contractId;

    const checkbox = doc.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "row-select";
    checkbox.checked = selectedIds.has(contractId);
    checkbox.disabled = busy;
    checkbox.dataset.contractId = contractId;
    checkbox.setAttribute("aria-label", `Select ${shortenContractId(contractId)}`);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) selectedIds.add(contractId);
      else selectedIds.delete(contractId);
      updateBatchControls();
    });

    const code = doc.createElement("code");
    code.textContent = shortenContractId(contractId);
    code.title = contractId;

    row.append(checkbox, code, rowBadge(status));

    const action = doc.createElement("button");
    action.type = "button";
    action.className = "button link";
    const watched = Boolean(status && status.inWatchlist);
    action.textContent = watched ? "Remove" : "Track";
    action.disabled = busy;
    action.addEventListener("click", () => {
      void (watched ? untrack(contractId) : track(contractId));
    });
    row.append(action);

    const outcome = rowOutcomes.get(contractId);
    if (outcome) {
      row.dataset.outcome = outcome.status;
      const note = doc.createElement("span");
      note.className = "row-outcome";
      note.dataset.outcome = outcome.status;
      note.textContent = outcome.message;
      row.append(note);
    }

    return row;
  }

  function render() {
    el.detectedList.textContent = "";
    const entries = [...rows.entries()];
    el.detectedPanel.hidden = entries.length === 0;
    el.emptyState.hidden = entries.length > 0;
    for (const [contractId, status] of entries) {
      el.detectedList.append(rowElement(contractId, status));
    }
    updateBatchControls();
    renderMeta();
  }

  /** Collects the contract IDs of the active tab, with a service-worker fallback. */
  async function collectDetected() {
    const tab = await getActiveTab();
    if (!tab || typeof tab.id !== "number") {
      setNotice("No active tab to inspect.", "info");
      return [];
    }
    try {
      const response = await sendTabMessage(tab.id, {
        type: MESSAGE.getDetected,
      });
      if (response && Array.isArray(response.contractIds)) {
        return response.contractIds;
      }
    } catch {
      // Not a supported page, or the content script is still starting up.
    }
    const fallback = await sendRuntimeMessage({
      type: MESSAGE.getScan,
      tabId: tab.id,
    });
    if (fallback && fallback.ok && fallback.scan) {
      return fallback.scan.contractIds || [];
    }
    return [];
  }

  /** @param {string[]} contractIds */
  async function loadStatuses(contractIds, force) {
    if (contractIds.length === 0) return;
    const response = await sendRuntimeMessage({
      type: MESSAGE.statusBatch,
      contractIds,
      force,
    });
    if (!response || !response.ok) {
      setConnection("error");
      setNotice(
        (response && response.error) || "Could not reach the Sorolens API"
      );
      return;
    }
    rows = new Map(
      response.statuses.map((status) => [status.contractId, status])
    );
    for (const id of [...selectedIds]) {
      if (!rows.has(id)) selectedIds.delete(id);
    }
    for (const id of [...rowOutcomes.keys()]) {
      if (!rows.has(id)) rowOutcomes.delete(id);
    }
    const firstError = response.statuses.find((status) => status.error);
    if (firstError) {
      setConnection("error");
      setNotice(
        `${shortenContractId(firstError.contractId)}: ${firstError.error}`
      );
    } else {
      setConnection("ok");
      setNotice("");
    }
  }

  /**
   * Sends `MESSAGE.track` for one ID and updates row status + outcome.
   * Leaves existing row state intact on failure.
   * @param {string} contractId
   */
  async function trackOne(contractId) {
    try {
      const response = await sendRuntimeMessage({
        type: MESSAGE.track,
        contractId,
      });
      if (!response || !response.ok) {
        const errorMessage = (response && response.error) || "Tracking failed";
        rowOutcomes.set(contractId, {
          status: "failed",
          message: errorMessage,
        });
        return { contractId, ok: false, error: errorMessage };
      }

      const warnings = (response.outcome && response.outcome.warnings) || [];
      const wantWatchlist = settings ? settings.trackWatchlist !== false : true;
      if (response.status) {
        rows.set(contractId, response.status);
      }

      if (wantWatchlist && response.status && !response.status.inWatchlist) {
        const failure = warnings.join(" ") || "Watchlist add failed";
        rowOutcomes.set(contractId, { status: "failed", message: failure });
        return { contractId, ok: false, error: failure };
      }

      const label =
        warnings.length > 0
          ? `Tracked (${warnings.join(" ")})`
          : wantWatchlist
            ? "Tracked"
            : "Registered";
      rowOutcomes.set(contractId, { status: "tracked", message: label });
      return {
        contractId,
        ok: true,
        warnings,
        status: response.status,
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error || "Tracking failed");
      rowOutcomes.set(contractId, { status: "failed", message });
      return { contractId, ok: false, error: message };
    }
  }

  /**
   * Runs bounded batch tracking for `targets`, skipping already-tracked IDs
   * when requested and recording per-ID outcomes.
   * @param {string[]} targets
   * @param {{ skipAlreadyTracked?: boolean }} [batchOptions]
   */
  async function runSubsetTrack(targets, { skipAlreadyTracked = true } = {}) {
    if (busy || targets.length === 0) return [];
    busy = true;

    const toRequest = [];
    for (const contractId of targets) {
      const existing = rows.get(contractId);
      if (skipAlreadyTracked && existing && existing.inWatchlist) {
        rowOutcomes.set(contractId, {
          status: "already-tracked",
          message: "Already tracked",
        });
      } else {
        rowOutcomes.set(contractId, {
          status: "pending",
          message: "Tracking…",
        });
        toRequest.push(contractId);
      }
    }
    render();

    if (toRequest.length > 0) {
      await processBounded(toRequest, concurrency, async (contractId) => {
        const result = await trackOne(contractId);
        render();
        return result;
      });
    }

    busy = false;
    render();

    const failures = targets.filter(
      (id) => rowOutcomes.get(id)?.status === "failed"
    );
    if (failures.length > 0) {
      setConnection("error");
      setNotice(
        `${failures.length} contract(s) failed to track — retry failed items.`
      );
    } else {
      setConnection("ok");
      setNotice("");
    }
    return targets.map((id) => ({
      contractId: id,
      ...rowOutcomes.get(id),
    }));
  }

  async function trackSelected() {
    const targets = selectedInRows();
    return runSubsetTrack(targets, { skipAlreadyTracked: true });
  }

  async function retryFailed() {
    const targets = failedSelections();
    return runSubsetTrack(targets, { skipAlreadyTracked: false });
  }

  /** @param {string} contractId */
  async function track(contractId) {
    busy = true;
    render();
    const result = await trackOne(contractId);
    busy = false;
    if (!result.ok) {
      setNotice(result.error);
      setConnection("error");
      render();
      return;
    }
    setNotice((result.warnings || []).join(" "));
    render();
  }

  /** @param {string} contractId */
  async function untrack(contractId) {
    busy = true;
    render();
    const response = await sendRuntimeMessage({
      type: MESSAGE.untrack,
      contractId,
    });
    busy = false;
    if (!response || !response.ok) {
      setNotice((response && response.error) || "Removing failed");
      render();
      return;
    }
    setNotice("");
    rows.set(contractId, response.status);
    rowOutcomes.delete(contractId);
    render();
  }

  async function loadSettings() {
    const response = await sendRuntimeMessage({ type: MESSAGE.getSettings });
    if (response && response.ok) {
      settings = response.settings;
    }
    renderMeta();
  }

  async function refresh({ force = false } = {}) {
    await loadSettings();
    const detected = await collectDetected();
    const ids = new Set(detected);
    for (const contractId of rows.keys()) ids.add(contractId);
    if (ids.size === 0) {
      render();
      setConnection(settings && settings.apiKey ? "unknown" : "error");
      if (!settings || !settings.apiKey) {
        setNotice(
          "Add your Sorolens API key in Settings to register untracked contracts.",
          "info"
        );
      }
      return;
    }
    await loadStatuses([...ids], force);
    render();
  }

  function onSubmit(event) {
    event.preventDefault();
    const contractId = normalizeContractId(el.manualInput.value);
    if (!contractId) {
      el.manualHint.textContent =
        "That does not look like a Soroban contract ID (C + 55 base32 characters).";
      el.manualHint.dataset.tone = "error";
      return;
    }
    el.manualHint.textContent = `Tracking ${shortenContractId(contractId)}…`;
    el.manualHint.dataset.tone = "info";
    el.manualInput.value = "";
    if (!rows.has(contractId)) {
      rows.set(contractId, { contractId, tracked: false, inWatchlist: false });
    }
    void track(contractId).then(() => {
      el.manualHint.textContent =
        "Paste a 56-character Soroban contract ID (starts with C).";
      el.manualHint.dataset.tone = "";
    });
  }

  if (el.selectAllButton) {
    el.selectAllButton.addEventListener("click", () => {
      for (const id of rows.keys()) selectedIds.add(id);
      render();
    });
  }
  if (el.clearSelectionButton) {
    el.clearSelectionButton.addEventListener("click", () => {
      selectedIds.clear();
      render();
    });
  }
  if (el.trackSelectedButton) {
    el.trackSelectedButton.addEventListener("click", () => {
      void trackSelected();
    });
  }
  if (el.retryFailedButton) {
    el.retryFailedButton.addEventListener("click", () => {
      void retryFailed();
    });
  }
  el.manualForm.addEventListener("submit", onSubmit);
  el.refreshButton.addEventListener("click", () => {
    void refresh({ force: true });
  });
  el.optionsButton.addEventListener("click", () => {
    void openOptionsPage();
  });

  return {
    el,
    rows: () => rows,
    selectedIds,
    rowOutcomes,
    refresh,
    trackSelected,
    retryFailed,
    render,
  };
}

if (
  typeof document !== "undefined" &&
  (typeof globalThis.browser !== "undefined" ||
    typeof globalThis.chrome !== "undefined") &&
  document.getElementById("detected-list")
) {
  const controller = createPopupController(document);
  // Opening the popup counts as reading the alerts behind the badge.
  void sendRuntimeMessage({ type: MESSAGE.markAlertsRead });
  void controller.refresh();
}
