// A stand-in for the Anthropic Messages API (#144, PR 144b-0), for the tests
// that start `next start` and need `POST /api/report` to reach a model
// without leaving the machine.
//
// Start it, then give the server ANTHROPIC_API_KEY=test-key and
// ANTHROPIC_BASE_URL=<stub.url>. The SDK posts to `/v1/messages?beta=true`;
// the stub answers that path and nothing else (anything else gets a 404, so a
// wrong path shows up as a failing call, not as a hang).
//
// Every call is counted when it arrives, before any delay, and its JSON body
// is kept. What a call answers is programmed:
//  - `stub.next(behavior)` queues a one-shot behavior, used by the next call;
//  - `stub.setDefault(behavior)` is what a call answers when nothing is queued
//    (at first: success with DEFAULT_TEXT, no delay).
//
// A behavior is `{ kind, text?, delayMs? }`:
//  - `{ kind: "text", text }`    200, a message with one text block;
//  - `{ kind: "refusal" }`       200, `stop_reason: "refusal"`;
//  - `{ kind: "empty" }`         200, a message with no content block;
//  - `{ kind: "error500" }`      500 with `x-should-retry: false`, so the SDK
//    gives up at once and does not retry.
// `delayMs` waits before answering.
//
// Plain JS with JSDoc, like the harness.

import { createServer } from "node:http";

/** What an unprogrammed call answers with. */
export const DEFAULT_TEXT = "نص تقرير تجريبي من الخادم الوهمي";

/**
 * @typedef {{ kind: "text", text?: string, delayMs?: number }
 *   | { kind: "refusal", delayMs?: number }
 *   | { kind: "empty", delayMs?: number }
 *   | { kind: "error500", delayMs?: number }} Behavior
 */

/**
 * @typedef {{
 *   url: string,
 *   calls: () => number,
 *   bodies: () => any[],
 *   next: (b: Behavior) => void,
 *   setDefault: (b: Behavior) => void,
 *   reset: () => void,
 *   stop: () => Promise<void>,
 * }} AnthropicStub
 */

/** @param {string} text @param {"end_turn" | "refusal"} stopReason @param {boolean} withContent */
function message(text, stopReason, withContent) {
  return {
    id: "msg_stub",
    type: "message",
    role: "assistant",
    model: "stub",
    content: withContent ? [{ type: "text", text }] : [],
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 10 },
  };
}

/**
 * Starts the stub on a free port of 127.0.0.1.
 * @returns {Promise<AnthropicStub>}
 */
export async function startAnthropicStub() {
  /** @type {Behavior} */
  let fallback = { kind: "text", text: DEFAULT_TEXT };
  /** @type {Behavior[]} */
  const queue = [];
  let count = 0;
  /** @type {any[]} */
  let kept = [];

  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0];
      if (req.method !== "POST" || path !== "/v1/messages") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: `stub: ${req.method} ${path}` } }));
        return;
      }
      count++;
      try {
        kept.push(JSON.parse(raw));
      } catch {
        kept.push(raw);
      }
      const b = queue.shift() ?? fallback;
      const answer = () => {
        if (b.kind === "error500") {
          res.writeHead(500, { "content-type": "application/json", "x-should-retry": "false" });
          res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "stub failure" } }));
          return;
        }
        const body =
          b.kind === "refusal"
            ? message("", "refusal", false)
            : b.kind === "empty"
              ? message("", "end_turn", false)
              : message(b.text ?? DEFAULT_TEXT, "end_turn", true);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (b.delayMs) setTimeout(answer, b.delayMs);
      else answer();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(undefined));
  });
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());

  return {
    url: `http://127.0.0.1:${port}`,
    calls: () => count,
    bodies: () => kept.slice(),
    next: (b) => void queue.push(b),
    setDefault: (b) => void (fallback = b),
    reset: () => {
      count = 0;
      kept = [];
      queue.length = 0;
    },
    stop: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    },
  };
}
