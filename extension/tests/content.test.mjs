import test from "node:test";
import assert from "node:assert/strict";

import { MESSAGE } from "../src/shared/messages.js";
import {
  CONTRACT_ID,
  OTHER_CONTRACT_ID,
  installFakeBrowser,
} from "./fixtures.mjs";

const THIRD_CONTRACT_ID = "C" + "C".repeat(55);

/**
 * Minimal deterministic DOM shim implementing the subset used by `content.js`
 * so the real module can be tested under plain Node with zero dependencies.
 */
function installFakeDom() {
  const previous = {
    document: globalThis.document,
    Node: globalThis.Node,
    NodeFilter: globalThis.NodeFilter,
    Element: globalThis.Element,
    location: globalThis.location,
  };

  const Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };
  const NodeFilter = { SHOW_TEXT: 4 };

  class FakeNode {
    constructor(nodeType, ownerDocument) {
      this.nodeType = nodeType;
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.childNodes = [];
    }

    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === Node.ELEMENT_NODE
        ? this.parentNode
        : null;
    }

    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
        ? this.parentNode.childNodes[idx + 1]
        : null;
    }

    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument.documentElement) return true;
        cur = cur.parentNode;
      }
      return false;
    }

    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
  }

  class FakeText extends FakeNode {
    constructor(value, ownerDocument) {
      super(Node.TEXT_NODE, ownerDocument);
      this.nodeValue = String(value);
    }
  }

  function matchesSimpleSelector(el, part) {
    const trimmed = part.trim();
    if (!trimmed) return false;

    const attrMatches = [
      ...trimmed.matchAll(/\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'))?\]/g),
    ];
    const tagOrClass = trimmed.replace(/\[[^\]]*\]/g, "");
    if (!tagOrClass && attrMatches.length === 0) return false;

    if (tagOrClass.startsWith(".")) {
      const cls = tagOrClass.slice(1);
      const classes = (el.className || "").split(/\s+/).filter(Boolean);
      if (!classes.includes(cls)) return false;
    } else if (tagOrClass) {
      if (el.tagName !== tagOrClass.toUpperCase()) return false;
    }

    for (const [, attrName, dblVal, sglVal] of attrMatches) {
      if (!el.hasAttribute(attrName)) return false;
      const expected = dblVal !== undefined ? dblVal : sglVal;
      if (expected !== undefined && el.getAttribute(attrName) !== expected) {
        return false;
      }
    }
    return true;
  }

  function matchesSelector(el, selector) {
    return selector
      .split(",")
      .some((part) => matchesSimpleSelector(el, part));
  }

  class FakeElement extends FakeNode {
    constructor(tagName, ownerDocument) {
      super(Node.ELEMENT_NODE, ownerDocument);
      this.tagName = tagName.toUpperCase();
      this._attrs = new Map();
      this.disabled = false;
    }

    get className() {
      return this.getAttribute("class") || "";
    }
    set className(val) {
      this.setAttribute("class", String(val));
    }

    get type() {
      return this.getAttribute("type") || "";
    }
    set type(val) {
      this.setAttribute("type", String(val));
    }

    get title() {
      return this.getAttribute("title") || "";
    }
    set title(val) {
      this.setAttribute("title", String(val));
    }

    get href() {
      return this.getAttribute("href") || "";
    }
    set href(val) {
      this.setAttribute("href", String(val));
    }

    get textContent() {
      return this.childNodes
        .map((c) => (c.nodeType === Node.TEXT_NODE ? c.nodeValue : c.textContent))
        .join("");
    }
    set textContent(val) {
      for (const child of [...this.childNodes]) {
        child.parentNode = null;
      }
      this.childNodes = [];
      if (val !== "" && val !== null && val !== undefined) {
        this.append(new FakeText(String(val), this.ownerDocument));
      }
    }

    setAttribute(name, value) {
      this._attrs.set(name, String(value));
    }
    getAttribute(name) {
      return this._attrs.has(name) ? this._attrs.get(name) : null;
    }
    hasAttribute(name) {
      return this._attrs.has(name);
    }
    removeAttribute(name) {
      this._attrs.delete(name);
    }

    append(...nodes) {
      for (const node of nodes) {
        const child =
          typeof node === "string"
            ? new FakeText(node, this.ownerDocument)
            : node;
        child.remove();
        child.parentNode = this;
        this.childNodes.push(child);
      }
    }

    insertBefore(newNode, referenceNode) {
      newNode.remove();
      newNode.parentNode = this;
      if (!referenceNode) {
        this.childNodes.push(newNode);
        return newNode;
      }
      const idx = this.childNodes.indexOf(referenceNode);
      if (idx === -1) this.childNodes.push(newNode);
      else this.childNodes.splice(idx, 0, newNode);
      return newNode;
    }

    insertAdjacentElement(position, element) {
      if (position === "afterend" && this.parentNode) {
        return this.parentNode.insertBefore(element, this.nextSibling);
      }
      throw new Error(`Unsupported insertAdjacentElement position: ${position}`);
    }

    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === Node.ELEMENT_NODE) {
        if (matchesSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }

    querySelectorAll(selector) {
      const results = [];
      const walk = (node) => {
        for (const child of node.childNodes) {
          if (child.nodeType === Node.ELEMENT_NODE) {
            if (matchesSelector(child, selector)) results.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return results;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const document = {
    documentElement: null,
    body: null,
    listeners: new Map(),
    createElement(tag) {
      return new FakeElement(tag, this);
    },
    createTextNode(text) {
      return new FakeText(text, this);
    },
    createTreeWalker(root, whatToShow) {
      const nodes = [];
      const collect = (node) => {
        for (const child of node.childNodes) {
          if (whatToShow === NodeFilter.SHOW_TEXT && child.nodeType === Node.TEXT_NODE) {
            nodes.push(child);
          }
          collect(child);
        }
      };
      collect(root);
      let index = -1;
      return {
        nextNode() {
          index += 1;
          return index < nodes.length ? nodes[index] : null;
        },
      };
    },
    querySelectorAll(selector) {
      return this.documentElement.querySelectorAll(selector);
    },
    querySelector(selector) {
      return this.documentElement.querySelector(selector);
    },
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
  };

  document.documentElement = new FakeElement("html", document);
  document.body = new FakeElement("body", document);
  document.documentElement.append(document.body);

  globalThis.document = document;
  globalThis.Node = Node;
  globalThis.NodeFilter = NodeFilter;
  globalThis.Element = FakeElement;
  globalThis.location = { href: "https://stellar.expert/explorer/public" };

  return {
    document,
    restore() {
      for (const [key, val] of Object.entries(previous)) {
        if (val === undefined) delete globalThis[key];
        else globalThis[key] = val;
      }
    },
  };
}

test("reused contract anchor refreshes button from A to B and keeps only B actionable across scans", async () => {
  const dom = installFakeDom();
  const browser = installFakeBrowser();
  const trackedCalls = [];
  const statusCalls = [];

  globalThis.chrome.runtime.sendMessage = (message, callback) => {
    if (message.type === MESSAGE.statusBatch) {
      statusCalls.push([...message.contractIds]);
      callback({
        ok: true,
        statuses: message.contractIds.map((contractId) => ({
          contractId,
          tracked: contractId === CONTRACT_ID,
          inWatchlist: contractId === CONTRACT_ID,
        })),
      });
      return undefined;
    }
    if (message.type === MESSAGE.track) {
      trackedCalls.push(message.contractId);
      callback({
        ok: true,
        outcome: { contractId: message.contractId, registered: true, inWatchlist: true, warnings: [] },
        status: { contractId: message.contractId, tracked: true, inWatchlist: true },
      });
      return undefined;
    }
    if (message.type === MESSAGE.scanResult) {
      callback({ ok: true });
      return undefined;
    }
    callback({ ok: true });
    return undefined;
  };

  try {
    const { __test__ } = await import("../src/content/content.js");
    __test__.resetState();

    const row = dom.document.createElement("div");
    const link = dom.document.createElement("a");
    link.setAttribute("href", `https://stellar.expert/explorer/public/contract/${CONTRACT_ID}`);
    link.textContent = CONTRACT_ID;
    row.append(link);
    dom.document.body.append(row);

    // First scan decorates A.
    await __test__.runScan();
    let buttons = dom.document.querySelectorAll(`[${__test__.UI_ATTRIBUTE}="button"]`);
    assert.equal(buttons.length, 1);
    const buttonA = buttons[0];
    assert.equal(buttonA.getAttribute(__test__.CONTRACT_ATTRIBUTE), CONTRACT_ID);
    assert.equal(buttonA.getAttribute(__test__.STATE_ATTRIBUTE), "watched");

    // Reuse the same <a> element for contract B (first updating href, even with
    // stale inner text or replaced text).
    link.setAttribute("href", `https://stellar.expert/explorer/public/contract/${OTHER_CONTRACT_ID}`);
    link.textContent = "Contract B";

    // Run several scans in a row.
    await __test__.runScan();
    await __test__.runScan();
    await __test__.runScan();

    buttons = dom.document.querySelectorAll(`[${__test__.UI_ATTRIBUTE}="button"]`);
    assert.equal(buttons.length, 1, "must keep exactly one button without duplicates");
    assert.equal(buttonA.isConnected, false, "stale control for A must be removed");
    assert.equal(
      dom.document.querySelectorAll(`[${__test__.CONTRACT_ATTRIBUTE}="${CONTRACT_ID}"]`).length,
      0
    );

    const buttonB = buttons[0];
    assert.equal(buttonB.getAttribute(__test__.CONTRACT_ATTRIBUTE), OTHER_CONTRACT_ID);
    assert.equal(buttonB.getAttribute(__test__.STATE_ATTRIBUTE), "idle");
    assert.deepEqual(__test__.getLastScanIds(), [OTHER_CONTRACT_ID]);

    // Only B is actionable via click.
    await __test__.onClick({
      target: buttonB,
      preventDefault() {},
      stopPropagation() {},
    });
    assert.deepEqual(trackedCalls, [OTHER_CONTRACT_ID]);
    assert.equal(buttonB.getAttribute(__test__.STATE_ATTRIBUTE), "watched");

    // Verify stale inner text inside a reused link does not resurrect A when href points to C.
    link.textContent = CONTRACT_ID;
    link.setAttribute("href", `https://stellar.expert/explorer/public/contract/${THIRD_CONTRACT_ID}`);
    await __test__.runScan();

    buttons = dom.document.querySelectorAll(`[${__test__.UI_ATTRIBUTE}="button"]`);
    assert.equal(buttons.length, 1);
    assert.equal(buttons[0].getAttribute(__test__.CONTRACT_ATTRIBUTE), THIRD_CONTRACT_ID);

    // Switching back to A works cleanly (counts and container tracking were cleared).
    link.setAttribute("href", `https://stellar.expert/explorer/public/contract/${CONTRACT_ID}`);
    link.textContent = CONTRACT_ID;
    await __test__.runScan();
    buttons = dom.document.querySelectorAll(`[${__test__.UI_ATTRIBUTE}="button"]`);
    assert.equal(buttons.length, 1);
    assert.equal(buttons[0].getAttribute(__test__.CONTRACT_ATTRIBUTE), CONTRACT_ID);

    // Switching the reused link to a non-contract href removes all buttons.
    link.setAttribute("href", "https://stellar.expert/explorer/public/account/GABC");
    link.textContent = "Account";
    await __test__.runScan();
    assert.equal(
      dom.document.querySelectorAll(`[${__test__.UI_ATTRIBUTE}="button"]`).length,
      0
    );

    __test__.resetState();
  } finally {
    browser.restore();
    dom.restore();
  }
});

test("isOwnMutation detects href attribute updates on links while ignoring Sorolens UI attributes", async () => {
  const dom = installFakeDom();
  const browser = installFakeBrowser();
  try {
    const { __test__ } = await import("../src/content/content.js");
    const link = dom.document.createElement("a");
    link.setAttribute("href", "https://stellar.expert/explorer/public/contract/" + CONTRACT_ID);
    dom.document.body.append(link);

    const uiButton = __test__.createButton(CONTRACT_ID);
    dom.document.body.append(uiButton);

    assert.equal(
      __test__.isOwnMutation({
        type: "attributes",
        target: link,
        attributeName: "href",
      }),
      false
    );
    assert.equal(
      __test__.isOwnMutation({
        type: "attributes",
        target: uiButton,
        attributeName: __test__.STATE_ATTRIBUTE,
      }),
      true
    );
  } finally {
    browser.restore();
    dom.restore();
  }
});
