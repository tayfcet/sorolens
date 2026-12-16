import assert from "node:assert/strict";
import { test } from "node:test";
import { SorolensClient, SorolensError } from "../dist/esm/index.js";

const STATS = { tracked_contracts: 42 };

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

test("retries 429 and honours Retry-After", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls <= 2)
      return json({ error: { code: "RATE_LIMITED" } }, 429, {
        "Retry-After": "0",
      });
    return json(STATS);
  };

  const client = new SorolensClient({
    baseUrl: "https://api.test",
    fetch: fetchImpl,
  });
  const stats = await client.globalStats();
  assert.equal(stats.tracked_contracts, 42);
  assert.equal(calls, 3);
});

test("permanent errors are not retried", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return json({ error: { code: "UNAUTHORIZED", message: "bad key" } }, 401);
  };

  const client = new SorolensClient({
    baseUrl: "https://api.test",
    fetch: fetchImpl,
  });
  await assert.rejects(
    () => client.globalStats(),
    (error) =>
      error instanceof SorolensError && error.status === 401 && error.permanent
  );
  assert.equal(calls, 1);
});

test("retries can be disabled", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return json({ error: "nope" }, 503);
  };
  const client = new SorolensClient({
    baseUrl: "https://api.test",
    fetch: fetchImpl,
    retry: false,
  });
  await assert.rejects(() => client.globalStats());
  assert.equal(calls, 1);
});

test("async iterators follow next_cursor", async () => {
  const urls = [];
  const fetchImpl = async (input) => {
    const url = new URL(String(input));
    urls.push(url);
    if (url.searchParams.get("cursor") === "page-2") {
      return json({ contracts: [{ id: "C3" }], next_cursor: "" });
    }
    return json({
      contracts: [{ id: "C1" }, { id: "C2" }],
      next_cursor: "page-2",
    });
  };

  const client = new SorolensClient({
    baseUrl: "https://api.test",
    fetch: fetchImpl,
  });
  const ids = [];
  for await (const contract of client.contracts({ limit: 2 }))
    ids.push(contract.id);
  assert.deepEqual(ids, ["C1", "C2", "C3"]);
  assert.equal(urls[0].searchParams.get("limit"), "2");
  assert.equal(urls[1].searchParams.get("cursor"), "page-2");
});

test("streams SSE and skips replayed ids", async () => {
  const encoder = new TextEncoder();
  const chunks = [
    'id: 1\ndata: {"n":1}\n\n',
    'id: 2\ndata: {"n":2}\n\n',
    'id: 2\ndata: {"n":2}\n\n',
    'id: 3\ndata: {"n":3}\n\n',
  ];
  let aborted = false;
  const fetchImpl = async (input, init) => {
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        init.signal.addEventListener("abort", () => {
          aborted = true;
          try {
            controller.close();
          } catch {
            // already closed
          }
        });
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };

  const controller = new AbortController();
  const client = new SorolensClient({
    baseUrl: "https://api.test",
    fetch: fetchImpl,
  });
  const ids = [];
  for await (const event of client.streamEvents({
    signal: controller.signal,
  })) {
    ids.push(event.id);
    if (ids.length === 3) controller.abort();
  }
  assert.deepEqual(ids, ["1", "2", "3"]);
  assert.equal(aborted, true);
});

test("streamEvents aborts promptly during a long reconnect backoff and cleans up resources", async (t) => {
  const scheduled = [];
  const cleared = new Set();
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, delay, ...args) => {
    const handle = realSetTimeout(fn, delay, ...args);
    scheduled.push({ handle, delay });
    return handle;
  });
  t.mock.method(globalThis, "clearTimeout", (handle) => {
    cleared.add(handle);
    return realClearTimeout(handle);
  });

  const controller = new AbortController();
  const signal = controller.signal;
  const activeListeners = new Set();
  const realAdd = signal.addEventListener.bind(signal);
  const realRemove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (type, listener, options) => {
    if (type === "abort") {
      if (options && typeof options === "object" && options.once) {
        const wrapped = (...args) => {
          activeListeners.delete(listener);
          if (typeof listener === "function") return listener(...args);
          return listener.handleEvent(...args);
        };
        activeListeners.add(listener);
        listener.__wrappedAbort = wrapped;
        return realAdd(type, wrapped, options);
      }
      activeListeners.add(listener);
    }
    return realAdd(type, listener, options);
  };
  signal.removeEventListener = (type, listener, options) => {
    if (type === "abort") {
      activeListeners.delete(listener);
      return realRemove(type, listener.__wrappedAbort ?? listener, options);
    }
    return realRemove(type, listener, options);
  };

  let fetchCalls = 0;
  let markFirstFetchFailed;
  const firstFetchFailed = new Promise((resolve) => {
    markFirstFetchFailed = resolve;
  });

  const fetchImpl = async () => {
    fetchCalls += 1;
    markFirstFetchFailed();
    throw new Error("transient network outage");
  };

  const client = new SorolensClient({
    baseUrl: "https://api.test",
    fetch: fetchImpl,
  });
  const iterator = client.streamEvents({
    signal,
    initialBackoffMs: 60_000,
    maxBackoffMs: 60_000,
    heartbeatTimeoutMs: 5_000,
  });

  try {
    const nextPromise = iterator.next();
    await firstFetchFailed;

    // Allow the catch block to enter the 30s-60s backoff sleep.
    await new Promise((resolve) => realSetTimeout(resolve, 15));
    const backoffTimers = scheduled.filter(
      (entry) => entry.delay >= 30_000 && entry.delay <= 60_000
    );
    assert.equal(backoffTimers.length, 1);
    assert.equal(activeListeners.size > 0, true);

    const startedAt = Date.now();
    controller.abort();
    const result = await nextPromise;
    const elapsedMs = Date.now() - startedAt;

    assert.deepEqual(result, { value: undefined, done: true });
    assert.equal(
      elapsedMs < 1000,
      true,
      `expected prompt abort settlement, took ${elapsedMs}ms`
    );
    assert.equal(fetchCalls, 1);
    assert.equal(cleared.has(backoffTimers[0].handle), true);
    assert.equal(activeListeners.size, 0);
  } finally {
    controller.abort();
  }
});

test("streamEvents removes backoff abort listener after normal retry completion", async () => {
  const controller = new AbortController();
  const signal = controller.signal;
  const activeListeners = new Set();
  const realAdd = signal.addEventListener.bind(signal);
  const realRemove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (type, listener, options) => {
    if (type === "abort") activeListeners.add(listener);
    return realAdd(type, listener, options);
  };
  signal.removeEventListener = (type, listener, options) => {
    if (type === "abort") activeListeners.delete(listener);
    return realRemove(type, listener, options);
  };

  const encoder = new TextEncoder();
  let fetchCalls = 0;
  let listenersDuringSecondFetch = -1;
  const fetchImpl = async (_input, init) => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      return json({ error: "temporary outage" }, 503);
    }
    listenersDuringSecondFetch = activeListeners.size;
    const stream = new ReadableStream({
      start(streamController) {
        streamController.enqueue(
          encoder.encode('id: 1\ndata: {"ok":true}\n\n')
        );
        init.signal.addEventListener("abort", () => {
          try {
            streamController.close();
          } catch {
            // already closed
          }
        });
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };

  const client = new SorolensClient({
    baseUrl: "https://api.test",
    fetch: fetchImpl,
  });
  const received = [];
  for await (const event of client.streamEvents({
    signal,
    initialBackoffMs: 10,
    maxBackoffMs: 10,
  })) {
    received.push(event);
    controller.abort();
  }

  assert.equal(fetchCalls, 2);
  assert.equal(received.length, 1);
  // Only the active attempt's single onAbort listener should have been registered on attempt 2.
  assert.equal(listenersDuringSecondFetch, 1);
  assert.equal(activeListeners.size, 0);
});
