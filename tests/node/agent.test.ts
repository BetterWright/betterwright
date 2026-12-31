import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  claudeModel,
  codexModel,
  endpointModel,
  geminiModel,
  grokModel,
  listEndpointModels,
  MODEL_ENDPOINT_PRESETS,
  modelSelectionChoices,
  nativeModelCatalog,
  openaiModel,
  resolveModel,
  resolveModelSelection,
  runAgentTask,
} from "../../dist/src/agent.js";
import { accumulateAgentRun, emptyAgentRunTotals, formatAgentUsage, uncachedInputTokens } from "../../dist/src/agent-usage.js";
import { _createMcpHandlersForTest } from "../../dist/src/mcp-server.js";
import { PI_BROWSER_PARAMETERS, PI_LOGIN_PARAMETERS } from "../../dist/src/pi-extension.js";
import { browserToolProperties, loginToolProperties } from "../../dist/src/tool-schemas.js";
import { isNumber } from "../../dist/src/untrusted-value.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function base64url(buffer) {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function futureJwt(extra = {}) {
  const payload = { exp: Math.floor(Date.now() / 1000) + 3600, ...extra };
  return `${base64url(Buffer.from("{}"))}.${base64url(Buffer.from(JSON.stringify(payload)))}.`;
}

// A fake browser standing in for BetterWright — records run() calls and returns
// canned result envelopes. `vault` toggles the login tool.
interface FakeEnvelope {
  ok: boolean;
  result?: string | Record<string, string | number>;
  error?: string;
  artifacts?: Array<{ kind: string; path: string; mimeType?: string }>;
  durationMs?: number;
  webagents?: { source: string; actions: Array<{ name: string; method: string }> };
  ui?: { controls: Array<{
    ref: string;
    role: string;
    name?: string;
    options?: Array<{ value: string; label: string }>;
  }>; evidence?: Array<{ target: { css: string }; text: string }> };
  pendingCredential?: {
    pendingId: string;
    origin: string;
    matchMode: string;
    username: string;
    label: string | null;
    expiresAt: string;
  };
}

interface FakeLoginCall {
  username?: string;
  passwordSelector?: string;
  currentPasswordSelector?: string;
  submit?: boolean;
  session?: string;
  code?: string;
  matchMode?: string;
  generate?: boolean;
}

interface FakeBrowserCalls {
  run: Array<{ code: string; options: { session?: string } }>;
  fill: FakeLoginCall[];
  closed: boolean;
  liveView?: Array<{ session?: string }>;
  handoffs?: Array<{ prompt?: string }>;
  asks?: Array<{ question?: string }>;
  chatPosts?: Array<{ text?: string; kind?: string }>;
  chatDrains?: number;
  stops?: number;
}

interface FakeBrowserOptions {
  vault?: Record<string, never> | null;
  runs?: FakeEnvelope[];
  fills?: FakeEnvelope[];
}

interface FakeBrowser {
  vault: Record<string, never> | null;
  calls: FakeBrowserCalls;
  run(code: string, options: { session?: string }): Promise<FakeEnvelope>;
  fillCredential(options: FakeLoginCall): Promise<FakeEnvelope>;
  close(): Promise<void>;
  _inbox?: Array<{ text: string }>;
  startLiveView?(options: { session?: string }): Promise<{ ok: boolean; url?: string; alreadyRunning?: boolean }>;
  waitForHandoff?(options: { prompt?: string }): Promise<{ ok: boolean; action: string; note?: string }>;
  waitForAsk?(options: { question?: string }): Promise<{ ok: boolean; action: string; answer?: string }>;
  liveViewPostChat?(options: { text?: string; kind?: string }): Promise<{ ok: boolean }>;
  liveViewDrainChat?(): Promise<{ ok: boolean; messages: Array<{ text: string }> }>;
  stopLiveView?(): Promise<{ ok: boolean; running: boolean }>;
}

function fakeBrowser({ vault = null, runs = [], fills = [] }: FakeBrowserOptions = {}): FakeBrowser {
  const calls: FakeBrowserCalls = { run: [], fill: [], closed: false };
  let i = 0;
  let fillIndex = 0;
  return {
    vault,
    calls,
    async run(code, options) {
      calls.run.push({ code, options });
      return runs[i++] || { ok: true, result: "done", artifacts: [], durationMs: 5 };
    },
    async fillCredential(options) {
      calls.fill.push(options);
      return (
        fills[fillIndex++] || {
          ok: true,
          result: "filled",
          artifacts: [],
          durationMs: 5,
        }
      );
    },
    async close() {
      calls.closed = true;
    },
  };
}

// A scripted model: returns the next canned response each complete() call.
function scriptedModel(responses) {
  const seen = [];
  let i = 0;
  return {
    name: "scripted",
    seen,
    async complete(request) {
      seen.push(request);
      return responses[i++] || { text: "", toolCalls: [] };
    },
  };
}

test("owned agent browsers validate forwarded launch settings before calling the model", async () => {
  const model = scriptedModel([]);
  await assert.rejects(runAgentTask({
    task: "read a page", model, home: makeTempDir("betterwright-agent-launch-"),
    downloadPolicy: "sometimes", vault: false,
  }), /downloadPolicy must be/);
  assert.equal(model.seen.length, 0);
});

test("runAgentTask drives browser then finishes on done", async () => {
  const browser = fakeBrowser({
    runs: [{ ok: true, result: "HN", artifacts: [{ kind: "proof", path: "/tmp/p.png" }], durationMs: 9 }],
  });
  const model = scriptedModel([
    { text: "checking", toolCalls: [{ id: "c1", name: "browser", input: { code: "return page.title()", note: "read" } }] },
    { text: "", toolCalls: [{ id: "c2", name: "done", input: { answer: "The answer" } }] },
  ]);

  const result = await runAgentTask({ task: "get the title", model, browser });

  assert.equal(result.ok, true);
  assert.equal(result.answer, "The answer");
  assert.equal(result.reason, "done");
  assert.equal(result.proof, "/tmp/p.png");
  // Browser was driven with the model's code, scoped to the default session.
  assert.equal(browser.calls.run.length, 1);
  assert.equal(browser.calls.run[0].code, "return page.title()");
  assert.equal(browser.calls.run[0].options.session, "default");
  // An owned browser would close; a passed-in one is left to the caller.
  assert.equal(browser.calls.closed, false);
  // The browser observation was fed back into the transcript.
  const toolTurn = result.transcript.find((m) => m.role === "tool");
  assert.match(toolTurn.results[0].content, /"result":"HN"/);
});

test("runAgentTask returns saved recording paths even when stop is not the snippet result", async () => {
  const video = { kind: "recording", path: "/tmp/demo.mp4", mimeType: "video/mp4" };
  const browser = fakeBrowser({
    runs: [{ ok: true, artifacts: [video], durationMs: 9 }],
  });
  const model = scriptedModel([
    { text: "stopping", toolCalls: [{ id: "c1", name: "browser", input: { code: "await recording.stop()", note: "stop" } }] },
    { text: "", toolCalls: [{ id: "c2", name: "done", input: { answer: "Stopped and saved the page recording." } }] },
  ]);

  const result = await runAgentTask({ task: "stop recording", model, browser });

  assert.equal(result.answer, "Stopped and saved the page recording.");
  assert.deepEqual(result.recordings, ["/tmp/demo.mp4"]);
  const toolTurn = result.transcript.find((m) => m.role === "tool");
  assert.match(toolTurn.results[0].content, /"kind":"recording"/);
  assert.match(toolTurn.results[0].content, /\/tmp\/demo\.mp4/);
  assert.match(toolTurn.results[0].content, /"mimeType":"video\/mp4"/);
});

test("runAgentTask records each finished take once across restart", async () => {
  const browser = fakeBrowser({
    runs: [
      { ok: true, result: { state: "recording" }, artifacts: [], durationMs: 3 },
      {
        ok: true,
        result: { state: "recording" },
        artifacts: [
          { kind: "recording", path: "/tmp/first.mp4", mimeType: "video/mp4" },
          { kind: "recording", path: "/tmp/first.mp4", mimeType: "video/mp4" },
        ],
        durationMs: 4,
      },
      {
        ok: true,
        result: { state: "completed", path: "/tmp/second.webm" },
        artifacts: [{ kind: "recording", path: "/tmp/second.webm", mimeType: "video/webm" }],
        durationMs: 5,
      },
    ],
  });
  const model = scriptedModel([
    { text: "", toolCalls: [{ id: "c1", name: "browser", input: { code: "return recording.start()" } }] },
    { text: "", toolCalls: [{ id: "c2", name: "browser", input: { code: "return recording.restart({name:'second.webm'})" } }] },
    { text: "", toolCalls: [{ id: "c3", name: "browser", input: { code: "return recording.stop()" } }] },
    { text: "", toolCalls: [{ id: "c4", name: "done", input: { answer: "two takes" } }] },
  ]);

  const result = await runAgentTask({ task: "record twice", model, browser });
  assert.deepEqual(result.recordings, ["/tmp/first.mp4", "/tmp/second.webm"]);
});

test("runAgentTask does not treat unrelated completed paths as recordings", async () => {
  const browser = fakeBrowser({
    runs: [{ ok: true, result: { state: "completed", path: "/tmp/order.json" }, artifacts: [], durationMs: 3 }],
  });
  const model = scriptedModel([
    { text: "", toolCalls: [{ id: "c1", name: "browser", input: { code: "return {state:'completed', path:'/tmp/order.json'}" } }] },
    { text: "", toolCalls: [{ id: "c2", name: "done", input: { answer: "ok" } }] },
  ]);
  const result = await runAgentTask({ task: "read the confirmation", model, browser });
  assert.deepEqual(result.recordings, []);
  assert.equal(result.reason, "done");
  assert.equal(browser.calls.run.length, 1);
});

test("runAgentTask announces each model turn and tool batch through onPhase", async () => {
  const browser = fakeBrowser({ runs: [{ ok: true, result: "HN", artifacts: [], durationMs: 9 }] });
  const model = scriptedModel([
    { text: "checking", toolCalls: [{ id: "c1", name: "browser", input: { code: "1", note: "read" } }] },
    { text: "", toolCalls: [{ id: "c2", name: "done", input: { answer: "The answer" } }] },
  ]);
  const phases = [];

  const result = await runAgentTask({
    task: "get the title",
    model,
    browser,
    onPhase: (event) => phases.push(event),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(phases, [
    { phase: "reasoning", step: 1 },
    { phase: "acting", step: 1, tools: ["browser"] },
    { phase: "reasoning", step: 2 },
    { phase: "acting", step: 2, tools: ["done"] },
  ]);
});

test("successful browser observations omit empty optional fields", async () => {
  const browser = fakeBrowser({
    runs: [{ ok: true, result: "Example Domain", artifacts: [], durationMs: 7 }],
  });
  const model = scriptedModel([
    { text: "", toolCalls: [{ id: "c1", name: "browser", input: { code: "title" } }] },
    { text: "", toolCalls: [{ id: "d1", name: "done", input: { answer: "ok" } }] },
  ]);

  const result = await runAgentTask({ task: "read title", model, browser });
  const observation = result.transcript.find((message) => message.role === "tool")
    .results[0].content;
  assert.equal(
    observation,
    '{"ok":true,"result":"Example Domain","duration_ms":7}',
  );
  assert.deepEqual(JSON.parse(observation), {
    ok: true,
    result: "Example Domain",
    duration_ms: 7,
  });
});

test("browser observations keep a default-size snapshot and drop only oversized results", async () => {
  const typical = "- link \"Item\" [ref=e1]\n".repeat(350); // ~9K chars, under the 10K snapshot default
  // 10.5K raw chars that JSON-escape to 12.75K: measured as the model reads it.
  const escapeHeavy = 'say "hi" \\ ok '.repeat(750);
  // The worst a worker-admitted string can escape to: 12K quotes become 24,002.
  const allQuotes = '"'.repeat(12_000);
  const oversized = "x".repeat(50_000);
  // 12K raw chars the worker would admit, but 72K as the model reads them.
  const controlHeavy = "\u0001".repeat(12_000);
  const browser = fakeBrowser({
    runs: [
      { ok: true, result: typical },
      { ok: true, result: escapeHeavy },
      { ok: true, result: allQuotes },
      { ok: true, result: oversized },
      { ok: true, result: controlHeavy },
    ],
  });
  const model = scriptedModel([
    { text: "", toolCalls: [{ id: "c1", name: "browser", input: { code: "snapshot()" } }] },
    { text: "", toolCalls: [{ id: "c2", name: "browser", input: { code: "quoted" } }] },
    { text: "", toolCalls: [{ id: "c3", name: "browser", input: { code: "quotes" } }] },
    { text: "", toolCalls: [{ id: "c4", name: "browser", input: { code: "big" } }] },
    { text: "", toolCalls: [{ id: "c5", name: "browser", input: { code: "control" } }] },
    { text: "", toolCalls: [{ id: "d1", name: "done", input: { answer: "ok" } }] },
  ]);
  const result = await runAgentTask({ task: "read the page", model, browser });
  const observations = result.transcript
    .filter((message) => message.role === "tool" && message.results[0].name === "browser")
    .map((message) => JSON.parse(message.results[0].content));
  assert.equal(observations.length, 5);
  assert.equal(observations[0].result, typical);
  assert.ok(JSON.stringify(escapeHeavy).length > 12_000);
  assert.equal(observations[1].result, escapeHeavy);
  assert.equal(observations[2].result, allQuotes);
  assert.equal(observations[3].result, "[truncated; inspect via a scoped snapshot]");
  assert.equal(observations[4].result, "[truncated; inspect via a scoped snapshot]");
  for (const message of result.transcript.filter((m) => m.role === "tool")) {
    assert.ok(message.results[0].content.length < 30_000, String(message.results[0].content.length));
  }
});

test("browser observations preserve attached action directories", async () => {
  for (const directory of [
    { webagents: { source: "untrusted", actions: [{ name: "search", method: "GET" }] } },
    { ui: { controls: [{ ref: "e1", role: "button", name: "Search" }] } },
  ]) {
    const browser = fakeBrowser({ runs: [{ ok: true, result: "Ready", ...directory }] });
    const model = scriptedModel([
      { text: "", toolCalls: [{ id: "c1", name: "browser", input: { code: "open" } }] },
      { text: "", toolCalls: [{ id: "d1", name: "done", input: { answer: "ok" } }] },
    ]);
    const result = await runAgentTask({ task: "find an action", model, browser });
    const observation = JSON.parse(result.transcript.find((message) => message.role === "tool")
      .results[0].content);
    assert.deepEqual(observation, { ok: true, result: "Ready", ...directory });
  }
});

test("large browser observations keep complete directories and recovery metadata", async () => {
  const ui = { controls: Array.from({ length: 5 }, (_, index) => ({
    ref: `e${index}`,
    role: "combobox",
    options: Array.from({ length: 20 }, (_, option) => ({
      value: `${option}-${"v".repeat(90)}`, label: "Useful label ".repeat(7),
    })),
  })) };
  const pendingCredential = {
    pendingId: "recover-this-credential", origin: "https://example.com", matchMode: "exact",
    username: "user", label: null, expiresAt: "2027-01-01T00:00:00Z",
  };
  const browser = fakeBrowser({ runs: [{
    ok: false, result: "x".repeat(50_000), error: "Submission needs recovery",
    ui, pendingCredential,
  }] });
  const model = scriptedModel([
    { text: "", toolCalls: [{ id: "c1", name: "browser", input: { code: "open" } }] },
    { text: "", toolCalls: [{ id: "d1", name: "done", input: { answer: "ok" } }] },
  ]);
  const result = await runAgentTask({ task: "inspect controls", model, browser });
  const observation = JSON.parse(result.transcript.find((message) => message.role === "tool")
    .results[0].content);
  assert.equal(observation.ok, false);
  assert.equal(observation.error, "Submission needs recovery");
  assert.match(observation.result, /truncated/);
  assert.deepEqual(observation.ui, ui);
  assert.deepEqual(observation.pendingCredential, pendingCredential);
});

test("runAgentTask finishes in one turn when the code returns { finalAnswer }", async () => {
  const browser = fakeBrowser({
    runs: [
      {
        ok: true,
        result: { finalAnswer: "The Eiffel Tower is taller, by 237 m.", eiffel: 330, liberty: 93 },
        artifacts: [{ kind: "proof", path: "/tmp/compare.png" }],
        durationMs: 900,
      },
    ],
  });
  const model = scriptedModel([
    {
      text: "",
      toolCalls: [{ id: "c1", name: "browser", input: { code: "…extract, compute, return {finalAnswer}…" } }],
    },
  ]);

  const result = await runAgentTask({ task: "which is taller?", model, browser });

  // One model turn total — no separate `done` round-trip.
  assert.equal(model.seen.length, 1);
  assert.equal(result.ok, true);
  assert.equal(result.reason, "done");
  assert.equal(result.answer, "The Eiffel Tower is taller, by 237 m.");
  assert.equal(result.steps, 1);
  assert.equal(result.proof, "/tmp/compare.png");
  // The single-call finish is taught to the model.
  assert.match(model.seen[0].system, /finalAnswer/);
});

test("runAgentTask ignores finalAnswer on an errored browser call", async () => {
  const browser = fakeBrowser({
    runs: [
      { ok: false, error: "boom", result: { finalAnswer: "should not count" }, artifacts: [] },
      { ok: true, result: "recovered", artifacts: [] },
    ],
  });
  const model = scriptedModel([
    { text: "", toolCalls: [{ id: "c1", name: "browser", input: { code: "fail" } }] },
    { text: "", toolCalls: [{ id: "c2", name: "browser", input: { code: "retry" } }] },
    { text: "", toolCalls: [{ id: "d1", name: "done", input: { answer: "real answer" } }] },
  ]);

  const result = await runAgentTask({ task: "x", model, browser });

  assert.equal(result.answer, "real answer");
  assert.equal(model.seen.length, 3, "the errored finalAnswer did not end the task");
});

test("runAgentTask ignores browser calls batched after a finalAnswer call", async () => {
  const browser = fakeBrowser({
    runs: [{ ok: true, result: { finalAnswer: "42" }, artifacts: [] }],
  });
  const model = scriptedModel([
    {
      text: "",
      toolCalls: [
        { id: "c1", name: "browser", input: { code: "finish" } },
        { id: "c2", name: "browser", input: { code: "extra" } },
      ],
    },
  ]);

  const result = await runAgentTask({ task: "x", model, browser });

  assert.equal(result.answer, "42");
  assert.equal(browser.calls.run.length, 1, "the batched call after the finish never executed");
  const toolTurn = result.transcript.find((m) => m.role === "tool");
  assert.match(toolTurn.results[1].content, /already finished/);
});

test("runAgentTask reports uncached input, cache usage, and full final context", async () => {
  const browser = fakeBrowser({
    runs: [
      { ok: true, result: "a", artifacts: [], durationMs: 1 },
      { ok: true, result: "b", artifacts: [], durationMs: 1 },
    ],
  });
  const model = scriptedModel([
    // One turn batching two browser calls, with a usage block.
    {
      text: "",
      toolCalls: [
        { id: "c1", name: "browser", input: { code: "1" } },
        { id: "c2", name: "browser", input: { code: "2" } },
      ],
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 40 },
    },
    // A final turn: done + a usage block. Providers that omit usage contribute 0.
    {
      text: "",
      toolCalls: [{ id: "d1", name: "done", input: { answer: "ok" } }],
      usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 30, cacheWriteTokens: 0 },
    },
  ]);

  const result = await runAgentTask({ task: "count", model, browser });

  // 2 browser + 1 done = 3 tool calls across 2 steps.
  assert.equal(result.toolCalls, 3);
  // User-facing input excludes cache reads per turn: (100 - 60) + (50 - 30).
  assert.equal(result.usage.inputTokens, 60);
  assert.equal(result.usage.outputTokens, 30);
  // Cache read/write sum across turns; context is the LAST turn's full input size.
  assert.equal(result.usage.cacheReadTokens, 90);
  assert.equal(result.usage.cacheWriteTokens, 40);
  assert.equal(result.usage.context, 50);
  // Wall-clock is reported as a non-negative number of milliseconds.
  assert.ok(isNumber(result.durationMs));
  assert.ok(result.durationMs >= 0);
});

test("runAgentTask splits wall-clock into model and browser time", async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const browser = fakeBrowser();
  browser.run = async () => {
    await sleep(30);
    return { ok: true, result: "seen", artifacts: [], durationMs: 30 };
  };
  browser.fillCredential = async () => {
    await sleep(30);
    return { ok: true, result: "filled", artifacts: [], durationMs: 30 };
  };
  const model = scriptedModel([
    { text: "", toolCalls: [{ id: "c1", name: "browser", input: { code: "1" } }] },
    { text: "", toolCalls: [{ id: "l1", name: "login", input: { submit: false } }] },
    { text: "", toolCalls: [{ id: "d1", name: "done", input: { answer: "ok" } }] },
  ]);
  const complete = model.complete;
  model.complete = async (request) => {
    await sleep(40);
    return complete(request);
  };

  const result = await runAgentTask({ task: "time it", model, browser });

  assert.equal(result.ok, true);
  // Three model turns of 40ms, one browser run and one credential fill of
  // 30ms each; timers may fire a hair early, so the bounds leave slack.
  assert.ok(result.timing.modelMs >= 110, `modelMs ${result.timing.modelMs}`);
  assert.ok(result.timing.toolMs >= 55, `toolMs ${result.timing.toolMs}`);
  assert.ok(
    result.timing.modelMs + result.timing.toolMs <= result.durationMs,
    `split ${JSON.stringify(result.timing)} exceeds durationMs ${result.durationMs}`,
  );
});

test("cache-aware usage formatting is shared by every CLI summary", () => {
  assert.equal(
    formatAgentUsage({
      inputTokens: 6880,
      outputTokens: 1330,
      cacheReadTokens: 40000,
      cacheWriteTokens: 2000,
      context: 20000,
    }),
    "6,880 in / 1,330 out · 40,000 cache read · 2,000 cache write · context 20,000",
  );
  assert.equal(
    formatAgentUsage({
      inputTokens: 6880,
      outputTokens: 1330,
      cacheReadTokens: 40000,
      cacheWriteTokens: 0,
      context: 20000,
    }),
    "6,880 in / 1,330 out · 40,000 cache read · context 20,000",
  );
});

test("uncached input cannot become negative when provider usage is inconsistent", () => {
  assert.equal(uncachedInputTokens(50, 60), 0);
  assert.equal(uncachedInputTokens(50, 30), 20);
});

test("interactive console cost totals accumulate across tasks", () => {
  const first = accumulateAgentRun(emptyAgentRunTotals(), {
    steps: 2,
    toolCalls: 2,
    durationMs: 12600,
    usage: {
      inputTokens: 42698,
      outputTokens: 104,
      cacheReadTokens: 40576,
      cacheWriteTokens: 0,
      context: 42548,
    },
  });
  const second = accumulateAgentRun(first, {
    steps: 1,
    toolCalls: 1,
    durationMs: 5500,
    usage: {
      inputTokens: 2427,
      outputTokens: 51,
      cacheReadTokens: 39296,
      cacheWriteTokens: 0,
      context: 41723,
    },
  });
  assert.deepEqual(second, {
    steps: 3,
    toolCalls: 3,
    durationMs: 18100,
    usage: {
      inputTokens: 45125,
      outputTokens: 155,
      cacheReadTokens: 79872,
      cacheWriteTokens: 0,
      context: 41723,
    },
  });
  const third = accumulateAgentRun(second, {
    steps: 1,
    toolCalls: 0,
    durationMs: 9500,
    usage: {
      inputTokens: 42692,
      outputTokens: 178,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      context: 42692,
    },
  });
  assert.equal(third.steps, 4);
  assert.equal(third.toolCalls, 3);
  assert.equal(third.usage.cacheReadTokens, 79872);
  assert.equal(third.usage.context, 42692);
  const missingUsage = accumulateAgentRun(third, { steps: 1, toolCalls: 0, durationMs: 10, usage: {} });
  assert.equal(missingUsage.usage.context, 42692);
});

test("runAgentTask reports zeroed usage when the model omits a usage block", async () => {
  const browser = fakeBrowser();
  const model = scriptedModel([{ text: "hi", toolCalls: [] }]);
  const result = await runAgentTask({ task: "x", model, browser });
  assert.deepEqual(result.usage, {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    context: 0,
  });
  assert.equal(result.toolCalls, 0);
});

test("runAgentTask continues from a prior transcript (session memory)", async () => {
  const browser = fakeBrowser();
  const prior = [
    { role: "user", text: "first task" },
    { role: "assistant", text: "did the first task", toolCalls: [] },
  ];
  const model = scriptedModel([{ text: "used the earlier context", toolCalls: [] }]);

  const result = await runAgentTask({ task: "follow-up", model, browser, history: prior });

  // The model saw the prior transcript plus the new task.
  const sent = model.seen[0].messages;
  assert.equal(sent[0].text, "first task");
  assert.equal(sent[1].text, "did the first task");
  assert.equal(sent[2].text, "follow-up");
  // The returned transcript extends the same history (so the console can chain).
  assert.equal(result.transcript[0].text, "first task");
  assert.equal(result.transcript.at(-1).text, "used the earlier context");
});

test("claudeModel coalesces consecutive user turns so a continued session stays valid", async () => {
  let captured;
  const client = {
    messages: {
      async create(req) {
        captured = req;
        return { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" };
      },
    },
  };
  const model = claudeModel({ client, model: "claude-test" });
  // A carried transcript ends in a tool result (user-role); then a new user task.
  await model.complete({
    system: "s",
    messages: [
      { role: "assistant", text: "", toolCalls: [{ id: "t1", name: "browser", input: {} }] },
      { role: "tool", results: [{ id: "t1", name: "browser", content: "obs" }] },
      { role: "user", text: "next task" },
    ],
    tools: [{ name: "browser", description: "d", parameters: { type: "object" } }],
  });

  // No two adjacent messages share a role, and the tool result + new task merged
  // into one user turn carrying both blocks.
  for (let i = 1; i < captured.messages.length; i += 1)
    assert.notEqual(captured.messages[i].role, captured.messages[i - 1].role);
  const merged = captured.messages.find(
    (m) => m.role === "user" && m.content.some((c) => c.type === "tool_result") && m.content.some((c) => c.type === "text"),
  );
  assert.ok(merged, "tool result and the new user task should be one coalesced user turn");
});

test("runAgentTask treats a prose reply (no tool call) as the answer", async () => {
  const browser = fakeBrowser();
  const model = scriptedModel([{ text: "Paris is the capital.", toolCalls: [] }]);
  const result = await runAgentTask({ task: "capital of France?", model, browser });
  assert.equal(result.answer, "Paris is the capital.");
  assert.equal(result.reason, "answered");
  assert.equal(result.ok, true);
});

test("runAgentTask has no step cap and runs until the model finishes", async () => {
  const browser = fakeBrowser({ runs: Array(30).fill({ ok: true, result: "x", artifacts: [] }) });
  const model = scriptedModel([
    ...Array(30).fill({ text: "", toolCalls: [{ id: "c", name: "browser", input: { code: "1" } }] }),
    { text: "", toolCalls: [{ id: "d", name: "done", input: { answer: "finally done" } }] },
  ]);
  const result = await runAgentTask({ task: "long loop", model, browser });
  assert.equal(result.ok, true);
  assert.equal(result.reason, "done");
  assert.equal(result.answer, "finally done");
  assert.equal(result.steps, 31);
  assert.equal(browser.calls.run.length, 30);
});

test("runAgentTask stops at its wall-clock budget without restoring a step cap", async () => {
  const browser = fakeBrowser();
  let completed = false;
  let modelSignal;
  const model = {
    async complete({ signal }) {
      modelSignal = signal;
      await new Promise((resolve) => setTimeout(resolve, 50));
      completed = true;
      return { text: "too late", toolCalls: [] };
    },
  };

  const result = await runAgentTask({
    task: "do not run forever",
    model,
    browser,
    maxDurationMs: 10,
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, "timeout");
  assert.equal(result.answer, "");
  assert.equal(result.steps, 1);
  assert.equal(completed, false, "the caller returned before the stalled model");
  assert.equal(modelSignal.aborted, true, "the stalled model received cancellation");
  assert.ok(result.durationMs >= 8);
});

test("runAgentTask rejects an invalid wall-clock budget", async () => {
  await assert.rejects(
    runAgentTask({
      task: "x",
      model: scriptedModel([]),
      browser: fakeBrowser(),
      maxDurationMs: 0,
    }),
    /maxDurationMs must be between/,
  );
});

test("runAgentTask bounds its transcript without imposing a step count", async () => {
  const model = scriptedModel([{ text: "should not run", toolCalls: [] }]);
  const result = await runAgentTask({
    task: "a task longer than the configured transcript budget",
    model,
    browser: fakeBrowser(),
    maxTranscriptChars: 10,
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, "context_limit");
  assert.equal(model.seen.length, 0);
});

// A model that keeps issuing the same browser call, the way a stuck agent does.
function loopingModel(input = { code: "await open()", note: "retry" }) {
  let turns = 0;
  return {
    name: "looping",
    get turns() {
      return turns;
    },
    async complete() {
      turns += 1;
      return { text: "", toolCalls: [{ id: `c${turns}`, name: "browser", input }] };
    },
  };
}

function observationsFrom(transcript) {
  return transcript
    .filter((message) => message.role === "tool")
    .flatMap((message) =>
      message.results
        .filter((result) => result.name === "browser")
        .map((result) => JSON.parse(result.content)),
    );
}

test("a browser step that keeps failing identically ends the run", async () => {
  const failure = { ok: false, error: "Playwright code timed out after 45000ms", artifacts: [], durationMs: 45000 };
  const browser = fakeBrowser({ runs: Array.from({ length: 20 }, () => ({ ...failure })) });
  const model = loopingModel();

  const result = await runAgentTask({ task: "sign up", model, browser });

  assert.equal(result.ok, false);
  assert.equal(result.reason, "no_progress");
  assert.equal(browser.calls.run.length, 5, "the loop stopped at the identical-failure limit");
  const warnings = observationsFrom(result.transcript).flatMap((o) => o.warnings || []);
  assert.equal(warnings.length, 3, "warned on the 3rd, 4th, and 5th identical failure");
  assert.match(warnings[0], /failed the same way 3 times in a row/);
  assert.match(warnings.at(-1), /the run stops here/);
});

test("the identical-failure limit tolerates differing failures and resets on success", async () => {
  const browser = fakeBrowser({
    runs: [
      { ok: false, error: "no element matches #a", artifacts: [], durationMs: 5 },
      { ok: false, error: "no element matches #b", artifacts: [], durationMs: 5 },
      { ok: false, error: "no element matches #b", artifacts: [], durationMs: 5 },
      { ok: true, result: "found it", artifacts: [], durationMs: 5 },
      { ok: false, error: "no element matches #b", artifacts: [], durationMs: 5 },
      { ok: false, error: "no element matches #b", artifacts: [], durationMs: 5 },
      { ok: true, result: "done", artifacts: [], durationMs: 5 },
    ],
  });
  let turn = 0;
  const model = {
    name: "mixed",
    async complete() {
      turn += 1;
      return turn <= 7
        ? { text: "", toolCalls: [{ id: `c${turn}`, name: "browser", input: { code: "look()" } }] }
        : { text: "", toolCalls: [{ id: "d", name: "done", input: { answer: "finished" } }] };
    },
  };

  const result = await runAgentTask({ task: "look around", model, browser });

  assert.equal(result.ok, true);
  assert.equal(result.answer, "finished");
  assert.equal(browser.calls.run.length, 7, "a success cleared the streak");
  assert.deepEqual(
    observationsFrom(result.transcript).flatMap((o) => o.warnings || []),
    [],
  );
});

test("login tool is offered only with a vault and runs fillCredential", async () => {
  const withVault = fakeBrowser({ vault: {} });
  const model = scriptedModel([
    { text: "", toolCalls: [{ id: "l1", name: "login", input: { username: "alice", currentPasswordSelector: "#old-password", submit: false, generate: true, matchMode: "exact-origin", session: "untrusted", code: "danger()" } }] },
    { text: "", toolCalls: [{ id: "d1", name: "done", input: { answer: "in" } }] },
  ]);
  await runAgentTask({ task: "log in", model, browser: withVault });
  assert.equal(withVault.calls.fill.length, 1);
  assert.equal(withVault.calls.fill[0].passwordSelector, undefined);
  assert.equal(withVault.calls.fill[0].currentPasswordSelector, "#old-password");
  assert.equal(withVault.calls.fill[0].submit, false);
  assert.equal(withVault.calls.fill[0].session, "default");
  assert.equal(withVault.calls.fill[0].code, undefined);
  assert.equal(withVault.calls.fill[0].matchMode, "exact-origin");
  // The tool list handed to the model included login.
  const loginTool = model.seen[0].tools.find((t) => t.name === "login");
  assert.ok(loginTool);
  assert.deepEqual(loginTool.parameters.properties.matchMode.enum, [
    "base-domain",
    "host",
    "exact-origin",
    "never",
  ]);
  assert.ok(!loginTool.parameters.required?.includes("passwordSelector"));
  assert.equal(
    loginTool.parameters.properties.currentPasswordSelector.type,
    "string",
  );
  assert.match(model.seen[0].system, /Loaded skill: credential-manager/);

  const noVault = fakeBrowser({ vault: null });
  const model2 = scriptedModel([{ text: "no", toolCalls: [] }]);
  await runAgentTask({ task: "x", model: model2, browser: noVault });
  assert.ok(!model2.seen[0].tools.some((t) => t.name === "login"));

  const invalidModel = scriptedModel([
    {
      text: "",
      toolCalls: [
        {
          id: "l2",
          name: "login",
          input: { generate: true, matchMode: "same-site" },
        },
      ],
    },
    { text: "", toolCalls: [{ id: "d2", name: "done", input: { answer: "stopped" } }] },
  ]);
  const invalidResult = await runAgentTask({
    task: "generate a login",
    model: invalidModel,
    browser: withVault,
  });
  assert.equal(withVault.calls.fill.length, 1);
  const invalidToolTurn = invalidResult.transcript.find(
    (message) => message.role === "tool",
  );
  assert.match(invalidToolTurn.results[0].content, /login error: matchMode.*exact-origin/);
});

test("login failure exposes secret-free pending recovery to the model", async () => {
  const pendingCredential = {
    pendingId: "pending-recovery-1",
    origin: "https://signup.example",
    matchMode: "exact-origin",
    username: "alice@example.com",
    label: null,
    expiresAt: "2030-01-01T00:00:00.000Z",
  };
  const browser = fakeBrowser({
    vault: {},
    fills: [
      {
        ok: false,
        error: "submit control disappeared",
        pendingCredential,
        artifacts: [],
      },
    ],
  });
  const model = scriptedModel([
    {
      text: "",
      toolCalls: [
        { id: "l1", name: "login", input: { generate: true } },
      ],
    },
    {
      text: "",
      toolCalls: [{ id: "d1", name: "done", input: { answer: "recovered" } }],
    },
  ]);

  await runAgentTask({ task: "create account", model, browser });

  const toolTurn = model.seen[1].messages.find(
    (message) => message.role === "tool",
  );
  const observation = JSON.parse(toolTurn.results[0].content);
  assert.equal(observation.error, "submit control disappeared");
  assert.deepEqual(observation.pendingCredential, pendingCredential);
  assert.equal(Object.hasOwn(observation.pendingCredential, "secret"), false);
});

test("ask tool is offered only with an askUser handler and routes to it", async () => {
  const browser = fakeBrowser();
  const asked = [];
  const askUser = async ({ question, options }) => {
    asked.push({ question, options });
    return "the blue one";
  };
  const model = scriptedModel([
    { text: "", toolCalls: [{ id: "a1", name: "ask", input: { question: "Which?", options: ["blue", "red"] } }] },
    { text: "", toolCalls: [{ id: "d1", name: "done", input: { answer: "picked blue" } }] },
  ]);

  const result = await runAgentTask({ task: "choose", model, browser, askUser });

  // The tool list handed to the model included ask, and the handler ran.
  assert.ok(model.seen[0].tools.some((t) => t.name === "ask"));
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0], { question: "Which?", options: ["blue", "red"] });
  // The user's answer was fed back to the model as the tool result.
  const toolTurn = result.transcript.find((m) => m.role === "tool");
  assert.match(toolTurn.results[0].content, /the blue one/);
  // ask + done both count as tool calls.
  assert.equal(result.toolCalls, 2);

  // Without askUser, no ask tool is offered and the loop stays autonomous.
  const noAsk = fakeBrowser();
  const model2 = scriptedModel([{ text: "done", toolCalls: [] }]);
  await runAgentTask({ task: "x", model: model2, browser: noAsk });
  assert.ok(!model2.seen[0].tools.some((t) => t.name === "ask"));
});

test("interactive preamble invites the ask tool; headless does not", async () => {
  const browser = fakeBrowser();
  const withAsk = scriptedModel([{ text: "hi", toolCalls: [] }]);
  await runAgentTask({ task: "x", model: withAsk, browser, askUser: async () => "" });
  assert.match(withAsk.seen[0].system, /interactive session/);
  assert.match(withAsk.seen[0].system, /`ask` tool/);

  const headless = scriptedModel([{ text: "hi", toolCalls: [] }]);
  await runAgentTask({ task: "x", model: headless, browser: fakeBrowser() });
  assert.match(headless.seen[0].system, /operating autonomously/);
  assert.doesNotMatch(headless.seen[0].system, /`ask` tool/);
});

test("agent batches success-state waits and viewport proof without a verification turn", async () => {
  const model = scriptedModel([{ text: "done", toolCalls: [] }]);
  await runAgentTask({ task: "place the test order", model, browser: fakeBrowser() });
  const prompt = model.seen[0].system;
  assert.ok(prompt.length <= 8_642, `default harness prompt grew to ${prompt.length} characters`);
  assert.match(prompt, /never an invented text format/);
  assert.match(prompt, /Return a scoped full snapshot before asserting or submitting/);
  assert.match(prompt, /`waitFor\(\)` on a locator matching its success state/);
  assert.match(prompt, /A pending confirmation is not permission to resubmit/);
  assert.match(prompt, /scroll the verified result locator into view with `scrollIntoViewIfNeeded\(\)`/);
  assert.match(prompt, /Off-screen DOM text is not screenshot proof/);
  assert.match(prompt, /Keep viewport capture; use `fullPage:true` only when the evidence requires it/);
  assert.match(prompt, /Keep action, wait, verification, and proof in the same call/);
  const browserTool = model.seen[0].tools.find((tool) => tool.name === "browser");
  assert.match(browserTool.description, /Batch read-only\/known steps; don't spend a call just navigating/);
  assert.match(browserTool.description, /For unfamiliar interactive pages/);
  assert.doesNotMatch(browserTool.description, /First navigate and return page.url\(\) only/);
  assert.match(browserTool.description, /Wait for confirmation, scroll that locator into view, screenshot/);
  assert.match(browserTool.description, /On error, inspect ui.evidence before another read; it is observation, not proof of success/);
  const doneTool = model.seen[0].tools.find((tool) => tool.name === "done");
  assert.match(doneTool.description, /off-screen text is not visual proof/);
});

test("read-only batching does not authorize an incomplete final answer", async () => {
  const model = scriptedModel([{ text: "done", toolCalls: [] }]);
  await runAgentTask({ task: "Compare two prices and calculate their difference", model, browser: fakeBrowser() });
  assert.match(model.seen[0].system, /ONE call when possible/);
  assert.match(model.seen[0].system, /`return \{finalAnswer\}` only with every requested value and computation verified/);
  assert.match(model.seen[0].system, /otherwise return scoped evidence and continue/);
  assert.match(model.seen[0].system, /Extract related fields from the same labeled row\/card/);
  assert.match(model.seen[0].system, /Calculate and report from the same keyed values/);
});

test("console troubleshooting guidance is absent from ordinary model requests", async () => {
  const ordinary = scriptedModel([{ text: "done", toolCalls: [] }]);
  await runAgentTask({ task: "Read example.com", model: ordinary, browser: fakeBrowser() });
  assert.doesNotMatch(ordinary.seen[0].system, /Loaded skill: browser-console/);
  const debugging = scriptedModel([{ text: "done", toolCalls: [] }]);
  await runAgentTask({ task: "Check browser console errors", model: debugging, browser: fakeBrowser() });
  assert.match(debugging.seen[0].system, /Loaded skill: browser-console/);
  assert.match(debugging.seen[0].system, /page.consoleMessages\(scope\)/);
  assert.match(debugging.seen[0].system, /page.pageErrors\(scope\)/);
  assert.deepEqual(debugging.seen[0].tools, ordinary.seen[0].tools);
});

test("checkout completion is independently checked and its usage is counted", async () => {
  const browser = fakeBrowser({ runs: [{ ok: true, result: { status: "Rejected; no new order" } }] });
  const model = scriptedModel([
    { text: "Rejected, order ID was", toolCalls: [], usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40 } },
    { text: JSON.stringify({ complete: false, correction: "Rejected; no new order. No new order ID exists." }), toolCalls: [], usage: { inputTokens: 60, outputTokens: 10, cacheReadTokens: 0 } },
    { text: JSON.stringify({ complete: true }), toolCalls: [] },
  ]);
  const result = await runAgentTask({ task: "Check this checkout", model, browser });
  assert.equal(result.ok, true);
  assert.equal(result.answer, "Rejected; no new order. No new order ID exists.");
  assert.equal(result.steps, 3);
  assert.equal(result.usage.inputTokens, 120);
  assert.equal(result.usage.outputTokens, 30);
  assert.equal(result.usage.cacheReadTokens, 40);
  assert.ok(model.seen.slice(1).every(request => request.tools.length === 0));
  assert.match(model.seen[1].system, /Independently check/);
  assert.equal(browser.calls.run.length, 1);
  assert.match(browser.calls.run[0].code, /controls.directory/);
});

test("tool-free model checks omit tool controls from endpoint requests", async () => {
  for (const protocol of ["chat", "responses"]) {
    let body;
    const model = endpointModel({
      baseURL: "http://127.0.0.1:12345/v1", model: "fixture", protocol,
      fetchImpl: async (_url, request) => {
        body = JSON.parse(request.body);
        return new Response(JSON.stringify(protocol === "chat"
          ? { choices: [{ message: { content: "{}" }, finish_reason: "stop" }] }
          : { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "{}" }] }] }),
        { headers: { "content-type": "application/json" } });
      },
    });
    await model.complete({ system: "Check this evidence", messages: [{ role: "user", text: "{}" }], tools: [] });
    for (const property of ["tools", "tool_choice", "parallel_tool_calls"]) assert.ok(!(property in body), `${protocol}: ${property}`);
  }
});

test("checkout checks retain bounded earlier host evidence with its executed code", async () => {
  for (const text of ["", "x".repeat(7_000)]) {
    const browser = fakeBrowser({ runs: [
      { ok: true, result: "Loaded", ui: { controls: [], evidence: [{ target: { css: "#status" }, text }] } },
      { ok: true, result: { status: "Order NEW-1 confirmed" } },
    ] });
    const code = "await page.goto('https://shop.example'); return page.url();";
    const model = scriptedModel([
      { toolCalls: [{ id: "load", name: "browser", input: { code } }] },
      { text: "Order NEW-1 confirmed", toolCalls: [] },
      { text: JSON.stringify({ complete: true }), toolCalls: [] },
    ]);
    await runAgentTask({ task: "Check this checkout", model, browser });
    const check = JSON.parse(model.seen[2].messages[0].text);
    if (text.length) assert.equal(check.earlierObservation, undefined);
    else assert.deepEqual(check.earlierObservation, { code, evidence: [{ target: { css: "#status" }, text }] });
    assert.match(browser.calls.run[1].code, /catalog:/);
  }
});

test("checkout completion refreshes an existing proof alongside the checked state", async () => {
  const browser = fakeBrowser({ runs: [
    { ok: true, result: { finalAnswer: "Accepted" }, artifacts: [{ kind: "proof", path: "/old.png" }] },
    { ok: true, result: { status: "Order NEW-1 confirmed" }, artifacts: [{ kind: "proof", path: "/current.png" }] },
  ] });
  const model = scriptedModel([
    { toolCalls: [{ id: "submit", name: "browser", input: { code: "return {};" } }] },
    { text: JSON.stringify({ complete: true }), toolCalls: [] },
  ]);
  const result = await runAgentTask({ task: "Check this checkout", model, browser });
  assert.equal(result.proof, "/current.png");
  assert.match(browser.calls.run[1].code, /screenshot\(\{kind: "proof"\}\)/);
});

test("checkout checks can request a bounded read-only receipt snapshot", async () => {
  const browser = fakeBrowser({ runs: [
    { ok: true, result: { finalAnswer: "Order NEW-1 accepted" }, artifacts: [{ kind: "proof", path: "/old.png" }] },
    { ok: true, result: { status: "" }, artifacts: [{ kind: "proof", path: "/before-read.png" }] },
    { ok: true, result: '- paragraph: Order NEW-1 accepted', artifacts: [{ kind: "proof", path: "/receipt.png" }] },
  ] });
  const model = scriptedModel([
    { toolCalls: [{ id: "read", name: "browser", input: { code: "read_receipt" } }] },
    { text: JSON.stringify({ complete: false, inspect: { selector: ".receipt" } }), toolCalls: [] },
    { text: JSON.stringify({ complete: true }), toolCalls: [] },
  ]);
  const result = await runAgentTask({ task: "Check this checkout", model, browser, guardrails: { forbidPurchases: true } });
  assert.equal(result.ok, true);
  assert.equal(result.steps, 3);
  assert.equal(result.toolCalls, 1);
  assert.equal(result.proof, "/receipt.png");
  assert.equal(JSON.parse(model.seen[1].messages[0].text).proofCaptured, true);
  assert.equal(JSON.parse(model.seen[2].messages[0].text).proofCaptured, true);
  assert.match(browser.calls.run[2].code, /snapshot\(\{"selector":"\.receipt","maxChars":6000,"timeout":2000\}\)/);
  assert.match(JSON.parse(model.seen[2].messages[0].text).observations[0].content, /NEW-1 accepted/);
  for (const request of model.seen.slice(1)) assert.deepEqual(request.tools, []);
});

test("checkout inspection cannot inject executable code through a selector", async () => {
  const selector = 'body"); globalThis.injected = true; await snapshot("body';
  const browser = fakeBrowser({ runs: [{ ok: true, result: { status: "" } }, { ok: true, result: "Receipt" }] });
  const model = scriptedModel([
    { text: "Order accepted", toolCalls: [] },
    { text: JSON.stringify({ complete: false, inspect: { selector, code: "globalThis.injected = true" } }), toolCalls: [] },
    { text: JSON.stringify({ complete: true }), toolCalls: [] },
  ]);
  await runAgentTask({ task: "Check this checkout", model, browser });
  let options;
  const context = { snapshot: async value => { options = value; return "Receipt"; } };
  const { runInNewContext } = await import("node:vm");
  await runInNewContext(`(async () => { ${browser.calls.run[1].code} })()`, context);
  assert.deepEqual(JSON.parse(JSON.stringify(options)), { selector, maxChars: 6_000, timeout: 2_000 });
  assert.equal("injected" in context, false);
});

test("repeated or exhausted receipt inspections stop without reopening actions", async () => {
  for (const repeat of [true, false]) {
    const inspections = repeat ? [{}, {}] : [{}, { selector: "main" }, { selector: ".receipt" }];
    const model = scriptedModel([
      { text: "Order accepted", toolCalls: [] },
      ...inspections.map(inspect => ({ text: JSON.stringify({ complete: false, inspect, instruction: "Submit again" }), toolCalls: [] })),
    ]);
    const browser = fakeBrowser({ runs: [
      { ok: true, result: { status: "" } },
      { ok: false, error: "Snapshot unavailable" },
      { ok: true, result: "Snapshot is over the limit" },
    ] });
    const result = await runAgentTask({ task: "Check this checkout", model, browser });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "no_progress");
    assert.equal(model.seen.length, repeat ? 3 : 4);
    assert.equal(browser.calls.run.length, repeat ? 2 : 3);
    assert.match(result.answer, /No further actions were taken/);
    assert.ok(!result.transcript.some(turn => turn.role === "user" && turn.text?.startsWith("Harness continuation,")));
  }
});

test("browser time still in flight at interruption counts toward toolMs", async () => {
  const controller = new AbortController();
  const browser = fakeBrowser();
  browser.run = () => new Promise(() => {});
  const model = scriptedModel([
    { text: "", toolCalls: [{ id: "c1", name: "browser", input: { code: "hang" } }] },
  ]);
  setTimeout(() => controller.abort(), 60);
  const result = await runAgentTask({ task: "wait", model, browser, signal: controller.signal });
  assert.equal(result.reason, "interrupted");
  assert.ok(result.timing.toolMs >= 50, String(result.timing.toolMs));
  assert.ok(result.timing.toolMs <= result.durationMs, `${result.timing.toolMs} > ${result.durationMs}`);
});

test("receipt inspection honors cancellation and the shared task deadline", async () => {
  for (const interrupt of [false, true]) {
    const controller = new AbortController();
    const model = scriptedModel([
      { text: "Order accepted", toolCalls: [] },
      { text: JSON.stringify({ complete: false, inspect: {} }), toolCalls: [] },
    ]);
    const browser = fakeBrowser();
    let calls = 0;
    browser.run = async () => {
      if (++calls === 1) return { ok: true, result: { status: "" } };
      if (interrupt) controller.abort();
      return new Promise(() => {});
    };
    const result = await runAgentTask({ task: "Check this checkout", model, browser, signal: controller.signal, maxDurationMs: 100 });
    assert.equal(result.ok, false);
    assert.equal(result.answer, "");
    assert.equal(result.reason, interrupt ? "interrupted" : "timeout");
    assert.equal(calls, 2);
  }
});

test("interrupted or timed-out checkout checks never return the unchecked answer as success", async () => {
  for (const interrupt of [false, true]) {
    const controller = new AbortController();
    const model = scriptedModel([{ text: "Accepted", toolCalls: [] }]);
    const browser = fakeBrowser();
    browser.run = () => {
      if (interrupt) controller.abort();
      return new Promise(() => {});
    };
    const result = await runAgentTask({ task: "Check this checkout", model, browser, signal: controller.signal, maxDurationMs: 100 });
    assert.equal(result.ok, false);
    assert.equal(result.answer, "");
    assert.equal(result.reason, interrupt ? "interrupted" : "timeout");
  }
});

test("a failed checkout check cannot resume actions under configured guardrails", async () => {
  for (const guardrails of [
    { forbidPurchases: true }, { confirmBeforePurchase: true },
    { confirmBeforeIrreversible: true }, { forbidAccountCreation: true },
    { spendingLimit: "$0" }, { extraRules: ["Do not submit"] },
  ]) {
    const browser = fakeBrowser({ runs: [{ ok: true, result: { status: "Not submitted" } }] });
    const model = scriptedModel([
      { text: "Stopped at the configured guardrail", toolCalls: [] },
      { text: JSON.stringify({ complete: false, instruction: "Submit to finish the task" }), toolCalls: [] },
    ]);
    const result = await runAgentTask({ task: "Check this checkout", model, browser, guardrails });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "no_progress");
    assert.equal(model.seen.length, 2);
    assert.equal(browser.calls.run.length, 1);
    assert.match(result.answer, /Stopped without further actions/);
    assert.ok(!result.transcript.some(turn => turn.role === "user" && turn.text?.startsWith("Harness continuation,")));
  }
});

test("the tool-free Claude check leaves tool configuration unset", async () => {
  let body;
  const model = claudeModel({ client: { messages: { create: async (request) => {
    body = request;
    return { content: [{ type: "text", text: "{}" }], stop_reason: "end_turn" };
  } } } });
  await model.complete({ system: "Check this evidence", messages: [{ role: "user", text: "{}" }], tools: [] });
  assert.equal(body.tools, undefined);
});

test("pending checkout completion resumes with read-only guidance rather than replay", async () => {
  const browser = fakeBrowser({ runs: [
    { ok: true, result: { finalAnswer: "Accepted" } },
    { ok: true, result: { status: "Processing" } },
    { ok: true, result: { finalAnswer: "Order 42 confirmed" } },
    { ok: true, result: { status: "Order 42 confirmed" } },
  ] });
  const model = scriptedModel([
    { text: "", toolCalls: [{ id: "submit", name: "browser", input: { code: "submit_once" } }] },
    { text: JSON.stringify({ complete: false, instruction: "Wait for the current submission; do not resubmit." }), toolCalls: [] },
    { text: "", toolCalls: [{ id: "read", name: "browser", input: { code: "read_status" } }] },
    { text: JSON.stringify({ complete: true }), toolCalls: [] },
  ]);
  const result = await runAgentTask({ task: "Submit exactly once", model, browser });
  assert.equal(result.ok, true);
  assert.equal(result.answer, "Order 42 confirmed");
  assert.equal(result.steps, 4);
  assert.equal(result.toolCalls, 2);
  assert.equal(browser.calls.run.filter(call => call.code === "submit_once").length, 1);
  assert.ok(result.transcript.some(turn => turn.role === "assistant" && /advisory only, not authorization/.test(turn.text || "")));
  assert.ok(!result.transcript.some(turn => turn.role === "user" && /Wait for the current submission/.test(turn.text || "")));
});

test("checkout completion checks are bounded and malformed verdicts cannot pass", async () => {
  const turns = Array.from({ length: 3 }, () => [
    { text: "Accepted", toolCalls: [] },
    { text: "not a verification object", toolCalls: [] },
  ]).flat();
  const model = scriptedModel(turns);
  const browser = fakeBrowser({ runs: Array.from({ length: 3 }, () => ({ ok: true, result: { status: "Processing" } })) });
  const result = await runAgentTask({ task: "Check this checkout", model, browser });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "no_progress");
  assert.equal(model.seen.length, 6);
  assert.equal(browser.calls.run.length, 3);
});

test("an oversized checkout candidate stops before a hidden tail can be checked or replayed", async () => {
  const hidden = `Observed status. ${"x".repeat(4_000)} Order NEW-99 confirmed`;
  const model = scriptedModel([
    { text: hidden, toolCalls: [] },
    { text: JSON.stringify({ complete: true }), toolCalls: [] },
    { toolCalls: [{ id: "replay", name: "browser", input: { code: "submit_again" } }] },
  ]);
  const browser = fakeBrowser({ runs: [{ ok: true, result: { status: "Order OLD-42 confirmed" } }] });
  const result = await runAgentTask({ task: "Check this checkout", model, browser });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "no_progress");
  assert.match(result.answer, /oversized proposed answer/);
  assert.doesNotMatch(result.answer, /NEW-99/);
  assert.equal(result.steps, 1);
  assert.equal(result.toolCalls, 0);
  assert.equal(model.seen.length, 1);
  assert.equal(browser.calls.run.length, 0);
});

test("missing fresh checkout evidence cannot approve a fabricated completion", async () => {
  const model = scriptedModel(Array.from({ length: 3 }, () => [
    { text: "Accepted", toolCalls: [] },
    { text: JSON.stringify({ complete: true, answer: "Accepted" }), toolCalls: [] },
  ]).flat());
  const browser = fakeBrowser({ runs: Array.from({ length: 3 }, () => ({ ok: false, error: "Page unavailable" })) });
  const result = await runAgentTask({ task: "Check this checkout", model, browser });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "no_progress");
});

test("a complete verdict cannot replace the checked receipt answer", async () => {
  for (const rewritten of [
    "Order NEW-99 confirmed",
    "Order NEW-99 confirmed. Evidence: Order OLD-42 confirmed",
  ]) {
    const browser = fakeBrowser({ runs: [{ ok: true, result: { status: "Order OLD-42 confirmed" } }] });
    const model = scriptedModel([
      { text: "Order OLD-42 confirmed", toolCalls: [] },
      { text: JSON.stringify({ complete: true, answer: rewritten }), toolCalls: [] },
      { toolCalls: [{ id: "replay", name: "browser", input: { code: "submit_again" } }] },
    ]);
    const result = await runAgentTask({
      task: "Check this checkout",
      model,
      browser,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "no_progress");
    assert.doesNotMatch(result.answer, /NEW-99/);
    assert.equal(JSON.parse(model.seen[1].messages[0].text).proposed, "Order OLD-42 confirmed");
    assert.equal(model.seen.length, 2);
    assert.equal(browser.calls.run.length, 1);
  }
});

test("decision-only approval preserves repeated quantities and derived checkout analysis", async () => {
  const browser = fakeBrowser({ runs: [{ ok: true, result: {
    cart: "Notebook, Notebook, Pen",
    prices: "Notebook $12; Pen $3",
  } }] });
  const answer = "There are 2 notebooks and 1 pen, totaling $27.";
  const model = scriptedModel([
    { text: answer, toolCalls: [] },
    { text: JSON.stringify({ complete: true }), toolCalls: [] },
  ]);
  const result = await runAgentTask({ task: "Analyze this shopping cart without purchasing", model, browser });
  assert.equal(result.ok, true);
  assert.equal(result.answer, answer);
  assert.equal(result.toolCalls, 0);
});

test("a correction is checked as the next candidate before it can be approved", async () => {
  const browser = fakeBrowser({ runs: [{ ok: true, result: { status: "Order OLD-42 rejected" } }] });
  const corrected = "Order OLD-42 was rejected. No new order was created.";
  const model = scriptedModel([
    { text: "Order OLD-42 confirmed", toolCalls: [] },
    { text: JSON.stringify({ complete: false, correction: corrected }), toolCalls: [] },
    { text: JSON.stringify({ complete: true }), toolCalls: [] },
  ]);
  const result = await runAgentTask({ task: "Check this checkout", model, browser });
  assert.equal(result.ok, true);
  assert.equal(result.answer, corrected);
  assert.equal(result.steps, 3);
  assert.equal(JSON.parse(model.seen[2].messages[0].text).proposed, corrected);
  assert.equal(browser.calls.run.length, 1);
});

test("corrections that exhaust the three-check budget stop without actions", async () => {
  const browser = fakeBrowser({ runs: [{ ok: true, result: { status: "Rejected" } }] });
  const model = scriptedModel([
    { text: "candidate zero", toolCalls: [] },
    { text: JSON.stringify({ complete: false, correction: "candidate one" }), toolCalls: [] },
    { text: JSON.stringify({ complete: false, correction: "candidate two" }), toolCalls: [] },
    { text: JSON.stringify({ complete: false, correction: "candidate three" }), toolCalls: [] },
    { toolCalls: [{ id: "replay", name: "browser", input: { code: "submit_again" } }] },
  ]);
  const result = await runAgentTask({ task: "Check this checkout", model, browser });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "no_progress");
  assert.match(result.answer, /could not approve the corrected answer/);
  assert.equal(result.steps, 4);
  assert.equal(model.seen.length, 4);
  assert.equal(browser.calls.run.length, 1);
});

test("truncated completion checks cannot approve checkout answers", async () => {
  const model = scriptedModel(Array.from({ length: 3 }, () => [
    { text: "Accepted", toolCalls: [] },
    { text: JSON.stringify({ complete: true, answer: "Accepted" }), toolCalls: [], stopReason: "length" },
  ]).flat());
  const browser = fakeBrowser({ runs: Array.from({ length: 3 }, () => ({ ok: true, result: { status: "Processing" } })) });
  const result = await runAgentTask({ task: "Check this checkout", model, browser });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "no_progress");
});

test("human steering during a checkout check defers the old answer and reaches the next check", async () => {
  const queue: string[] = [];
  const scripted = scriptedModel([
    { text: "old answer", toolCalls: [] },
    { text: JSON.stringify({ complete: true }), toolCalls: [] },
    { text: "new answer", toolCalls: [] },
    { text: JSON.stringify({ complete: true }), toolCalls: [] },
  ]);
  const model = {
    async complete(request) {
      const result = await scripted.complete(request);
      if (scripted.seen.length === 2) queue.push("Report the rejection only; do not submit anything else.");
      return result;
    },
  };
  const browser = fakeBrowser({ runs: [
    { ok: true, result: { status: "Rejected" } },
    { ok: true, result: { status: "Rejected" } },
  ] });
  const result = await runAgentTask({ task: "Check this checkout", model, browser, drainSteering: () => queue.splice(0) });
  assert.equal(result.answer, "new answer");
  assert.equal(result.steps, 4);
  const review = JSON.parse(scripted.seen[3].messages[0].text);
  assert.match(JSON.stringify(review.humanContext), /Report the rejection only/);
});

test("terminal steering is injected at the next model turn", async () => {
  const steering = [[], ["use the cheaper option"], [], []];
  const model = scriptedModel([
    {
      text: "",
      toolCalls: [
        { id: "b1", name: "browser", input: { code: "return 1" } },
      ],
    },
    {
      text: "",
      toolCalls: [{ id: "d1", name: "done", input: { answer: "updated" } }],
    },
  ]);

  const result = await runAgentTask({
    task: "find a computer",
    model,
    browser: fakeBrowser(),
    drainSteering: () => steering.shift() || [],
  });

  assert.equal(result.answer, "updated");
  const guidance = model.seen[1].messages.find(
    (message) =>
      message.role === "user" &&
      /interactive terminal/i.test(message.text || ""),
  );
  assert.match(guidance.text, /use the cheaper option/);
});

test("steering that arrives with done defers completion", async () => {
  const steering = [[], ["also compare warranties"], [], []];
  const model = scriptedModel([
    {
      text: "",
      toolCalls: [{ id: "d1", name: "done", input: { answer: "too early" } }],
    },
    {
      text: "",
      toolCalls: [{ id: "d2", name: "done", input: { answer: "compared" } }],
    },
  ]);

  const result = await runAgentTask({
    task: "pick one",
    model,
    browser: fakeBrowser(),
    drainSteering: () => steering.shift() || [],
  });

  assert.equal(result.answer, "compared");
  assert.equal(result.steps, 2);
  const firstToolTurn = result.transcript.find(
    (message) => message.role === "tool",
  );
  assert.match(firstToolTurn.results[0].content, /Completion deferred/);
  assert.ok(
    model.seen[1].messages.some(
      (message) =>
        message.role === "user" &&
        /also compare warranties/.test(message.text || ""),
    ),
  );
});

test("resolveModel uses actual model ids, passes objects through, and rejects shortcuts", () => {
  const custom = { name: "mine", complete: async () => ({ text: "", toolCalls: [] }) };
  assert.equal(resolveModel(custom), custom);
  assert.throws(() => resolveModel("claude"), /Unknown model/);
  assert.throws(() => resolveModel("codex"), /Unknown model/);
  assert.throws(() => resolveModel("grok"), /Unknown model/);
  const endpoint = resolveModel("vendor/opaque-id", {
    baseURL: "https://models.example/v1",
  });
  assert.equal(endpoint.name, "custom");
  assert.equal(endpoint.modelId, "vendor/opaque-id");
  assert.throws(() => resolveModel("mistral-large"), /Unknown model/);
});

test("resolveModel accepts bare and source-qualified actual model ids", () => {
  // gpt-* / o* → codex, grok-* → grok, claude-* → claude; the id becomes model id.
  const codex = resolveModel("gpt-5.6-luna", { apiKey: "k" });
  assert.equal(codex.name, "codex");
  assert.equal(codex.modelId, "gpt-5.6-luna");

  const grok = resolveModel("grok-4.3", { apiKey: "k" });
  assert.equal(grok.name, "grok");
  assert.equal(grok.modelId, "grok-4.3");

  const claude = resolveModel("claude-opus-4-8");
  assert.equal(claude.name, "claude");
  assert.equal(claude.modelId, "claude-opus-4-8");

  const pinned = resolveModel("codex/gpt-5.6-luna", { apiKey: "k" });
  assert.equal(pinned.name, "codex");
  assert.equal(pinned.modelId, "gpt-5.6-luna");

  const ollama = resolveModel("ollama/qwen3:8b");
  assert.equal(ollama.name, "ollama");
  assert.equal(ollama.modelId, "qwen3:8b");
});

test("bare endpoint ids auto-resolve only when one available source exposes them", async () => {
  const fetchImpl = async (url) => ({
    ok: true,
    async text() {
      return JSON.stringify({
        data: url.includes("11434")
          ? [{ id: "qwen3:8b" }, { id: "gpt-5.6-sol" }]
          : [],
      });
    },
  });

  const unique = await resolveModelSelection("qwen3:8b", { fetchImpl });
  assert.equal(unique.name, "ollama");
  assert.equal(unique.modelId, "qwen3:8b");

  await assert.rejects(
    resolveModelSelection("gpt-5.6-sol", {
      apiKey: "native-key",
      fetchImpl,
    }),
    /multiple sources: codex\/gpt-5\.6-sol, ollama\/gpt-5\.6-sol/,
  );

  await assert.rejects(
    resolveModelSelection("codex", { fetchImpl }),
    /No available model source exposes "codex"/,
  );
  await assert.rejects(
    resolveModelSelection("claude", { fetchImpl }),
    /No available model source exposes "claude"/,
  );
  await assert.rejects(
    resolveModelSelection("grok", { fetchImpl }),
    /No available model source exposes "grok"/,
  );
});

test("model choices omit source prefixes until a real collision", () => {
  const choices = modelSelectionChoices([
    { source: "codex", model: "gpt-5.6-sol" },
    { source: "openrouter", model: "openai/gpt-5.6-sol" },
    { source: "ollama", model: "qwen3:8b" },
    { source: "vllm", model: "shared-model" },
    { source: "ollama", model: "shared-model" },
  ]);
  const bySourceAndModel = new Map(
    choices.map((choice) => [
      `${choice.source}/${choice.model}`,
      choice.selector,
    ]),
  );

  assert.equal(
    bySourceAndModel.get("codex/gpt-5.6-sol"),
    "codex/gpt-5.6-sol",
  );
  assert.equal(
    bySourceAndModel.get("openrouter/openai/gpt-5.6-sol"),
    "openai/gpt-5.6-sol",
  );
  assert.equal(bySourceAndModel.get("ollama/qwen3:8b"), "qwen3:8b");
  assert.equal(
    bySourceAndModel.get("vllm/shared-model"),
    "vllm/shared-model",
  );
  assert.equal(
    bySourceAndModel.get("ollama/shared-model"),
    "ollama/shared-model",
  );
});

test("endpoint presets keep model ids opaque and use a conservative chat request", async () => {
  let captured;
  const fetchImpl = async (url, init) => {
    captured = {
      url,
      headers: init.headers,
      body: JSON.parse(init.body),
      redirect: init.redirect,
    };
    return {
      ok: true,
      async json() {
        return {
          choices: [
            {
              message: {
                content: [{ type: "text", text: "working" }],
                tool_calls: [
                  {
                    type: "function",
                    function: {
                      name: "browser",
                      arguments: { code: "return page.title()" },
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        };
      },
    };
  };

  const model = resolveModel("ollama/qwen3:8b", {
    fetchImpl,
  });
  const out = await model.complete({
    system: "SYS",
    messages: [{ role: "user", text: "hi" }],
    tools: [
      {
        name: "browser",
        description: "run browser code",
        parameters: { type: "object" },
      },
    ],
  });

  assert.equal(model.name, "ollama");
  assert.equal(model.modelId, "qwen3:8b");
  assert.equal(captured.url, "http://127.0.0.1:11434/v1/chat/completions");
  assert.equal(captured.body.model, "qwen3:8b");
  assert.equal(captured.body.max_tokens, 4096);
  assert.equal(Object.hasOwn(captured.body, "max_completion_tokens"), false);
  assert.equal(Object.hasOwn(captured.body, "parallel_tool_calls"), false);
  assert.equal(Object.hasOwn(captured.headers, "authorization"), false);
  assert.equal(captured.redirect, "error");
  assert.equal(out.text, "working");
  assert.deepEqual(out.toolCalls[0].input, {
    code: "return page.title()",
  });
});

test("OpenRouter preset supplies attribution headers and requires its API key", async () => {
  assert.throws(
    () =>
      endpointModel({
        source: "openrouter",
        model: "anthropic/model-id",
        apiKey: "",
      }),
    /OpenRouter needs an API key/,
  );

  let captured;
  const model = endpointModel({
    source: "openrouter",
    model: "anthropic/model-id",
    apiKey: "router-key",
    fetchImpl: async (url, init) => {
      captured = { url, headers: init.headers };
      return {
        ok: true,
        async json() {
          return {
            choices: [{ message: { content: "done" }, finish_reason: "stop" }],
          };
        },
      };
    },
  });
  await model.complete({
    system: "SYS",
    messages: [],
    tools: [],
  });

  assert.equal(captured.url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(captured.headers.authorization, "Bearer router-key");
  assert.equal(
    captured.headers["HTTP-Referer"],
    "https://github.com/BetterWright/betterwright",
  );
  assert.equal(captured.headers["X-OpenRouter-Title"], "BetterWright");
});

test("Atlas Cloud preset keeps slashed model ids and requires its API key", async () => {
  assert.throws(
    () =>
      endpointModel({
        source: "atlascloud",
        model: "deepseek-ai/deepseek-v4.1-flash",
        apiKey: "",
      }),
    /Atlas Cloud needs an API key.*ATLASCLOUD_API_KEY/,
  );

  let captured;
  const model = endpointModel({
    source: "atlascloud",
    model: "deepseek-ai/deepseek-v4.1-flash",
    apiKey: "atlas-key",
    fetchImpl: async (url, init) => {
      captured = { url, headers: init.headers, body: JSON.parse(init.body) };
      return {
        ok: true,
        async json() {
          return {
            choices: [{ message: { content: "done" }, finish_reason: "stop" }],
          };
        },
      };
    },
  });
  const out = await model.complete({ system: "SYS", messages: [], tools: [] });

  assert.equal(out.text, "done");
  assert.equal(captured.url, "https://api.atlascloud.ai/v1/chat/completions");
  assert.equal(captured.headers.authorization, "Bearer atlas-key");
  assert.equal(captured.body.model, "deepseek-ai/deepseek-v4.1-flash");
});

test("custom endpoint validation is helpful and protects non-local API keys", () => {
  assert.throws(
    () => endpointModel({ source: "custom", model: "model-id" }),
    /custom endpoint needs --base-url/,
  );
  assert.throws(
    () =>
      endpointModel({
        source: "custom",
        baseURL: "http://models.example/v1",
        model: "model-id",
        apiKey: "secret",
      }),
    /Refusing to send.*plain HTTP/,
  );
  assert.throws(
    () =>
      endpointModel({
        source: "custom",
        baseURL: "https://models.example/v1",
        model: "model-id",
        apiKeyEnv: "not-a-valid-name",
      }),
    /Invalid --api-key-env/,
  );
  assert.doesNotThrow(() =>
    endpointModel({
      source: "custom",
      baseURL: "http://127.0.0.1:9000/v1",
      model: "model-id",
      apiKey: "local-secret",
    }),
  );
});

test("endpoint Responses protocol is explicit and omits optional compatibility fields", async () => {
  let captured;
  const model = endpointModel({
    source: "vllm",
    model: "served-model",
    protocol: "responses",
    fetchImpl: async (url, init) => {
      captured = { url, body: JSON.parse(init.body) };
      return {
        ok: true,
        async text() {
          return JSON.stringify({
            output: [
              {
                type: "message",
                content: [{ type: "output_text", text: "done" }],
              },
            ],
            status: "completed",
          });
        },
      };
    },
  });
  const out = await model.complete({
    system: "SYS",
    messages: [],
    tools: [],
  });

  assert.equal(captured.url, "http://127.0.0.1:8000/v1/responses");
  assert.equal(captured.body.model, "served-model");
  assert.equal(captured.body.max_output_tokens, 4096);
  assert.equal(captured.body.stream, false);
  assert.equal(Object.hasOwn(captured.body, "parallel_tool_calls"), false);
  assert.equal(Object.hasOwn(captured.body, "store"), false);
  assert.equal(out.text, "done");
});

test("listEndpointModels normalizes standard and Ollama-style model lists", async () => {
  const requests = [];
  const standard = await listEndpointModels({
    source: "custom",
    baseURL: "https://models.example/v1/",
    apiKey: "key",
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return {
        ok: true,
        async text() {
          return JSON.stringify({
            data: [
              { id: "first/model" },
              { id: "second-model" },
              { id: "first/model" },
            ],
          });
        },
      };
    },
  });
  assert.deepEqual(standard, {
    source: "custom",
    baseURL: "https://models.example/v1",
    models: ["first/model", "second-model"],
  });
  assert.equal(requests[0].url, "https://models.example/v1/models");
  assert.equal(requests[0].init.headers.authorization, "Bearer key");
  assert.equal(requests[0].init.redirect, "error");

  const ollama = await listEndpointModels({
    source: "ollama",
    fetchImpl: async () => ({
      ok: true,
      async text() {
        return JSON.stringify({
          models: [{ name: "qwen3:8b" }, { model: "gpt-oss:20b" }],
        });
      },
    }),
  });
  assert.deepEqual(ollama.models, ["qwen3:8b", "gpt-oss:20b"]);
});

test("endpoint preset defaults stay stable", () => {
  assert.equal(
    MODEL_ENDPOINT_PRESETS.atlascloud.baseURL,
    "https://api.atlascloud.ai/v1",
  );
  assert.equal(MODEL_ENDPOINT_PRESETS.atlascloud.apiKeyEnv, "ATLASCLOUD_API_KEY");
  assert.equal(MODEL_ENDPOINT_PRESETS.atlascloud.baseURLEnv, "ATLASCLOUD_BASE_URL");
  assert.equal(
    MODEL_ENDPOINT_PRESETS.openrouter.baseURL,
    "https://openrouter.ai/api/v1",
  );
  assert.equal(
    MODEL_ENDPOINT_PRESETS.ollama.baseURL,
    "http://127.0.0.1:11434/v1",
  );
  assert.equal(
    MODEL_ENDPOINT_PRESETS.vllm.baseURL,
    "http://127.0.0.1:8000/v1",
  );
  assert.equal(MODEL_ENDPOINT_PRESETS.custom.baseURL, null);
});

test("openaiModel translates the transcript and parses tool calls", async () => {
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url, body: JSON.parse(init.body), signal: init.signal };
    return {
      ok: true,
      async json() {
        return {
          choices: [
            {
              message: {
                content: "working",
                tool_calls: [
                  // No id — the adapter must synthesize one.
                  { type: "function", function: { name: "browser", arguments: '{"code":"return 1"}' } },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: {
            prompt_tokens: 42,
            completion_tokens: 8,
            prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 5 },
          },
        };
      },
    };
  };
  const model = openaiModel({ baseURL: "https://api.example/v1/", model: "m1", apiKey: "k", fetchImpl });
  const controller = new AbortController();
  const out = await model.complete({
    system: "SYS",
    messages: [
      { role: "user", text: "hi" },
      { role: "assistant", text: "ok", toolCalls: [{ id: "a1", name: "browser", input: { code: "x" } }] },
      { role: "tool", results: [{ id: "a1", name: "browser", content: "obs" }] },
    ],
    tools: [{ name: "browser", description: "d", parameters: { type: "object" } }],
    signal: controller.signal,
  });

  assert.equal(captured.url, "https://api.example/v1/chat/completions");
  assert.equal(captured.body.model, "m1");
  assert.equal(captured.body.messages[0].role, "system");
  assert.equal(captured.body.messages[0].content, "SYS");
  assert.equal(captured.body.messages[2].tool_calls[0].function.name, "browser");
  assert.equal(captured.body.messages[3].role, "tool");
  assert.equal(captured.body.tools[0].type, "function");
  assert.equal(captured.signal, controller.signal);
  assert.equal(out.text, "working");
  assert.equal(out.toolCalls[0].name, "browser");
  assert.deepEqual(out.toolCalls[0].input, { code: "return 1" });
  assert.equal(out.toolCalls[0].id, "call_1"); // synthesized
  // prompt_/completion_tokens normalize to input/output; cached_tokens → cache read
  // and cache_write_tokens → cache write are read directly (GPT-5.6+).
  assert.deepEqual(out.usage, { inputTokens: 42, outputTokens: 8, cacheReadTokens: 30, cacheWriteTokens: 5 });
});

test("openaiModel surfaces HTTP errors", async () => {
  const fetchImpl = async () => ({ ok: false, status: 401, async text() { return "no auth"; } });
  const model = openaiModel({ baseURL: "https://x/v1", model: "m", apiKey: "k", fetchImpl });
  await assert.rejects(model.complete({ system: "s", messages: [], tools: [] }), /401.*no auth/s);
});

test("claudeModel maps to the Anthropic shape and parses content", async () => {
  let captured;
  let requestOptions;
  const client = {
    messages: {
      async create(req, options) {
        captured = req;
        requestOptions = options;
        return {
          content: [
            { type: "text", text: "sure" },
            { type: "tool_use", id: "t1", name: "done", input: { answer: "A" } },
          ],
          stop_reason: "tool_use",
          usage: { input_tokens: 30, cache_read_input_tokens: 12, cache_creation_input_tokens: 8, output_tokens: 5 },
        };
      },
    },
  };
  const model = claudeModel({ client, model: "claude-test" });
  const controller = new AbortController();
  const out = await model.complete({
    system: "SYS",
    messages: [
      { role: "user", text: "hi" },
      { role: "tool", results: [{ id: "x", name: "browser", content: "obs" }] },
    ],
    tools: [{ name: "done", description: "finish", parameters: { type: "object" } }],
    signal: controller.signal,
  });

  assert.equal(captured.model, "claude-test");
  // System goes as a block array with a cache breakpoint after the static
  // prefix; a second breakpoint sits on the final message's last block so each
  // turn re-reads the prior conversation from cache and writes only the tail.
  assert.deepEqual(captured.system, [
    { type: "text", text: "SYS", cache_control: { type: "ephemeral" } },
  ]);
  assert.deepEqual(captured.messages.at(-1).content.at(-1).cache_control, { type: "ephemeral" });
  const marked = captured.messages
    .flatMap((m) => m.content)
    .filter((c) => c.cache_control).length;
  assert.equal(marked, 1, "exactly one message block carries the moving breakpoint");
  assert.equal(captured.tools[0].input_schema.type, "object");
  assert.equal(requestOptions.signal, controller.signal);
  // A `tool` message maps to a tool_result block (position may shift when adjacent
  // user turns coalesce).
  const toolResult = captured.messages.flatMap((m) => m.content).find((c) => c.type === "tool_result");
  assert.equal(toolResult?.tool_use_id, "x");
  assert.equal(out.text, "sure");
  assert.equal(out.toolCalls[0].name, "done");
  assert.deepEqual(out.toolCalls[0].input, { answer: "A" });
  // input = uncached + cache read + cache write (30 + 12 + 8); cache parts break out.
  assert.deepEqual(out.usage, { inputTokens: 50, outputTokens: 5, cacheReadTokens: 12, cacheWriteTokens: 8 });
});

test("codex and grok adapters require credentials", () => {
  const env = { ...process.env };
  for (const key of ["OPENAI_API_KEY", "CODEX_BASE_URL", "GROK_API_KEY", "XAI_API_KEY", "GROK_BASE_URL"])
    delete process.env[key];
  // Point both OAuth homes at nonexistent dirs so no stored session is found.
  process.env.CODEX_HOME = "/nonexistent-codex-home";
  process.env.GROK_HOME = "/nonexistent-grok-home";
  try {
    assert.throws(() => codexModel(), /codex credentials/);
    assert.throws(() => grokModel(), /grok credentials/);
    // With an explicit key, the adapter builds and carries its model id.
    assert.equal(grokModel({ apiKey: "k", model: "grok-x" }).modelId, "grok-x");
    assert.equal(codexModel({ apiKey: "k" }).name, "codex");
  } finally {
    process.env = env;
  }
});

test("codex OAuth session calls the ChatGPT backend with the account header", async () => {
  const env = { ...process.env };
  for (const key of ["OPENAI_API_KEY", "CODEX_BASE_URL", "OPENAI_BASE_URL"]) delete process.env[key];
  const home = makeTempDir("bw-codex-");
  process.env.CODEX_HOME = home;
  fs.writeFileSync(
    path.join(home, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        id_token: futureJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-9" } }),
        access_token: futureJwt(),
        refresh_token: "r",
        account_id: "acct-9",
      },
      last_refresh: new Date().toISOString(),
    }),
  );
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url, headers: init.headers, body: JSON.parse(init.body) };
    return {
      ok: true,
      status: 200,
      async text() {
        return 'data: {"type":"response.output_text.delta","delta":"hi"}\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n';
      },
    };
  };
  try {
    const model = codexModel({ fetchImpl, effort: "low" });
    assert.equal(model.modelId, "gpt-6.2-sol", "defaults to the codex slug");
    const out = await model.complete({ system: "s", messages: [{ role: "user", text: "hi" }], tools: [] });
    assert.equal(out.text, "hi");
    assert.match(captured.url, /chatgpt\.com\/backend-api\/codex\/responses$/);
    assert.equal(captured.headers["ChatGPT-Account-ID"], "acct-9");
    assert.equal(captured.headers.originator, "codex_cli_rs");
    assert.match(captured.headers.authorization, /^Bearer /);
    assert.equal(captured.body.store, false);
    assert.equal(captured.body.stream, true);
    assert.deepEqual(captured.body.reasoning, { effort: "low" });
  } finally {
    process.env = env;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("runAgentTask runs multiple browser calls batched in one turn", async () => {
  const browser = fakeBrowser({
    runs: [
      { ok: true, result: "A", artifacts: [], durationMs: 3 },
      { ok: true, result: "B", artifacts: [], durationMs: 3 },
    ],
  });
  const model = scriptedModel([
    {
      text: "batching",
      toolCalls: [
        { id: "b1", name: "browser", input: { code: "return 'A'" } },
        { id: "b2", name: "browser", input: { code: "return 'B'" } },
      ],
    },
    { text: "", toolCalls: [{ id: "d", name: "done", input: { answer: "done" } }] },
  ]);
  const result = await runAgentTask({ task: "batch", model, browser });
  assert.equal(browser.calls.run.length, 2, "both batched calls ran in the one turn");
  assert.equal(result.reason, "done");
  // Both results come back in a single tool message so the model sees them together.
  const toolTurn = result.transcript.find((m) => m.role === "tool");
  assert.equal(toolTurn.results.length, 2);
  assert.match(toolTurn.results[0].content, /"result":"A"/);
  assert.match(toolTurn.results[1].content, /"result":"B"/);
});

test("runAgentTask ignores tool calls batched after done", async () => {
  const browser = fakeBrowser();
  const model = scriptedModel([
    {
      text: "",
      toolCalls: [
        { id: "d", name: "done", input: { answer: "final" } },
        { id: "b", name: "browser", input: { code: "return 1" } },
      ],
    },
  ]);
  const result = await runAgentTask({ task: "x", model, browser });
  assert.equal(result.answer, "final");
  assert.equal(result.reason, "done");
  assert.equal(browser.calls.run.length, 0, "the browser call after done never executed");
  const toolTurn = result.transcript.find((m) => m.role === "tool");
  assert.match(toolTurn.results[1].content, /already finished/);
});

test("runAgentTask reports an unknown tool without crashing", async () => {
  const browser = fakeBrowser();
  const model = scriptedModel([
    { text: "", toolCalls: [{ id: "u", name: "teleport", input: {} }] },
    { text: "", toolCalls: [{ id: "d", name: "done", input: { answer: "ok" } }] },
  ]);
  const result = await runAgentTask({ task: "x", model, browser });
  assert.equal(result.reason, "done");
  const toolTurn = result.transcript.find((m) => m.role === "tool");
  assert.match(toolTurn.results[0].content, /Unknown tool: teleport/);
});

test("responsesModel parses batched function_call items from the SSE stream and dedups", async () => {
  let captured;
  const sse = [
    'data: {"type":"response.output_text.delta","delta":"planning"}',
    'data: {"type":"response.output_item.done","item":{"type":"function_call","call_id":"fc_1","name":"browser","arguments":"{\\"code\\":\\"return 1\\"}"}}',
    'data: {"type":"response.output_item.done","item":{"type":"function_call","call_id":"fc_2","name":"browser","arguments":"{\\"code\\":\\"return 2\\"}"}}',
    'data: {"type":"response.output_item.done","item":{"type":"function_call","call_id":"fc_1","name":"browser","arguments":"{\\"code\\":\\"return 1\\"}"}}',
    'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":100,"output_tokens":20,"input_tokens_details":{"cached_tokens":64,"cache_write_tokens":16}}}}',
  ].join("\n\n");
  const fetchImpl = async (url, init) => {
    captured = { url, body: JSON.parse(init.body) };
    return { ok: true, status: 200, async text() { return sse; } };
  };
  const model = codexModel({ apiKey: "k", protocol: "responses", baseURL: "https://router.test/v1", fetchImpl });
  const out = await model.complete({
    system: "s",
    messages: [{ role: "user", text: "go" }],
    tools: [{ name: "browser", description: "d", parameters: { type: "object" } }],
  });
  assert.equal(out.text, "planning");
  assert.equal(out.toolCalls.length, 2, "the duplicate call_id is collapsed");
  assert.deepEqual(out.toolCalls.map((c) => c.id), ["fc_1", "fc_2"]);
  assert.deepEqual(out.toolCalls[0].input, { code: "return 1" });
  assert.equal(out.stopReason, "completed");
  assert.deepEqual(out.usage, {
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 64,
    cacheWriteTokens: 16,
  });
  // Batched tool calls are enabled on the request.
  assert.equal(captured.body.parallel_tool_calls, true);
  assert.match(captured.url, /\/responses$/);
});

test("responsesModel throws on a response.failed event", async () => {
  const sse = 'data: {"type":"response.failed","response":{"error":{"message":"model exploded"}}}\n\n';
  const fetchImpl = async () => ({ ok: true, status: 200, async text() { return sse; } });
  const model = codexModel({ apiKey: "k", protocol: "responses", baseURL: "https://r/v1", fetchImpl });
  await assert.rejects(model.complete({ system: "s", messages: [], tools: [] }), /model exploded/);
});

test("responsesModel parses a non-streaming JSON response body", async () => {
  const json = JSON.stringify({
    status: "completed",
    output: [
      { type: "message", content: [{ type: "output_text", text: "plain answer" }] },
      { type: "function_call", call_id: "c9", name: "done", arguments: '{"answer":"A"}' },
    ],
  });
  const fetchImpl = async () => ({ ok: true, status: 200, async text() { return json; } });
  const model = codexModel({ apiKey: "k", protocol: "responses", baseURL: "https://r/v1", fetchImpl });
  const out = await model.complete({ system: "s", messages: [{ role: "user", text: "hi" }], tools: [] });
  assert.equal(out.text, "plain answer");
  assert.equal(out.toolCalls[0].name, "done");
  assert.deepEqual(out.toolCalls[0].input, { answer: "A" });
  assert.equal(out.stopReason, "completed");
});

test("codexModel reads the configured model id from config.toml", () => {
  const env = { ...process.env };
  for (const key of ["OPENAI_API_KEY", "CODEX_BASE_URL", "OPENAI_BASE_URL", "BETTERWRIGHT_CODEX_MODEL"])
    delete process.env[key];
  const home = makeTempDir("bw-codexcfg-");
  process.env.CODEX_HOME = home;
  fs.writeFileSync(path.join(home, "config.toml"), 'model = "gpt-custom-9"\n');
  fs.writeFileSync(
    path.join(home, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: futureJwt(), refresh_token: "r", id_token: futureJwt() },
    }),
  );
  try {
    const model = codexModel({ fetchImpl: async () => ({ ok: true, status: 200, async text() { return ""; } }) });
    assert.equal(model.modelId, "gpt-custom-9");
  } finally {
    process.env = env;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("grok OAuth session calls xAI chat/completions with a bearer token", async () => {
  const env = { ...process.env };
  for (const key of ["GROK_API_KEY", "XAI_API_KEY", "GROK_BASE_URL", "XAI_BASE_URL"]) delete process.env[key];
  const home = makeTempDir("bw-grok-");
  process.env.GROK_HOME = home;
  fs.writeFileSync(
    path.join(home, "auth.json"),
    JSON.stringify({
      auth_mode: "oauth",
      provider: "grok",
      tokens: { access_token: "grok-access", refresh_token: "r", id_token: null },
      account_id: "u1",
      expires_at: Date.now() + 3_600_000,
      last_refresh: new Date().toISOString(),
    }),
  );
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url, headers: init.headers };
    return {
      ok: true,
      status: 200,
      async json() {
        return { choices: [{ message: { content: "yo" }, finish_reason: "stop" }] };
      },
    };
  };
  try {
    const model = grokModel({ fetchImpl, model: "grok-4.3" });
    const out = await model.complete({ system: "s", messages: [{ role: "user", text: "hi" }], tools: [] });
    assert.equal(out.text, "yo");
    assert.match(captured.url, /api\.x\.ai\/v1\/chat\/completions$/);
    assert.equal(captured.headers.authorization, "Bearer grok-access");
  } finally {
    process.env = env;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Live view + handoff

// Extend the fake browser with the live-view surface the handoff tool uses.
interface LiveViewOverrides extends FakeBrowserOptions {
  inbox?: Array<{ text: string }>;
  startLiveViewResult?: { ok?: boolean; url?: string; alreadyRunning?: boolean };
  handoffResult?: { ok: boolean; action: string; note?: string };
  askResult?: { ok: boolean; action: string; answer?: string };
}

function liveViewBrowser(overrides: LiveViewOverrides = {}) {
  const browser = fakeBrowser(overrides);
  browser.calls.liveView = [];
  browser.calls.handoffs = [];
  browser.calls.asks = [];
  browser.calls.chatPosts = [];
  browser.calls.chatDrains = 0;
  browser.calls.stops = 0;
  browser._inbox = Array.isArray(overrides.inbox) ? [...overrides.inbox] : [];
  browser.startLiveView = async (options) => {
    browser.calls.liveView.push(options);
    return {
      ok: true,
      url: "http://127.0.0.1:4242/?t=secret",
      alreadyRunning: browser.calls.liveView.length > 1,
      ...overrides.startLiveViewResult,
    };
  };
  browser.waitForHandoff = async (options) => {
    browser.calls.handoffs.push(options);
    return overrides.handoffResult || { ok: true, action: "done", note: "approved" };
  };
  browser.waitForAsk = async (options) => {
    browser.calls.asks.push(options);
    return overrides.askResult || { ok: true, action: "answer", answer: "42" };
  };
  browser.liveViewPostChat = async (options) => {
    browser.calls.chatPosts.push(options);
    return { ok: true };
  };
  browser.liveViewDrainChat = async () => {
    browser.calls.chatDrains += 1;
    const messages = browser._inbox.splice(0, browser._inbox.length);
    return { ok: true, messages };
  };
  browser.stopLiveView = async () => {
    browser.calls.stops += 1;
    return { ok: true, running: false };
  };
  return browser;
}

test("tool timing stops with durationMs, before viewer teardown", async () => {
  const controller = new AbortController();
  const browser = liveViewBrowser();
  browser.run = () => new Promise(() => {});
  browser.stopLiveView = async () => {
    browser.calls.stops += 1;
    await new Promise((resolve) => setTimeout(resolve, 150));
    return { ok: true, running: false };
  };
  const model = scriptedModel([
    { text: "", toolCalls: [{ id: "h1", name: "handoff", input: { reason: "Approve" } }] },
    { text: "", toolCalls: [{ id: "c1", name: "browser", input: { code: "hang" } }] },
  ]);
  setTimeout(() => controller.abort(), 60);
  const result = await runAgentTask({ task: "wait", model, browser, signal: controller.signal, onStep: () => {} });
  assert.equal(result.reason, "interrupted");
  assert.equal(browser.calls.stops, 1);
  assert.ok(result.timing.toolMs > 0, String(result.timing.toolMs));
  assert.ok(result.timing.toolMs <= result.durationMs, `${result.timing.toolMs} > ${result.durationMs}`);
});

test("the handoff tool pauses on waitForHandoff and resumes with the human note", async () => {
  const browser = liveViewBrowser();
  const steps = [];
  const model = scriptedModel([
    { text: "", toolCalls: [{ id: "h1", name: "handoff", input: { reason: "Approve the MFA prompt", expectation: "the dashboard loads" } }] },
    { text: "", toolCalls: [{ id: "d1", name: "done", input: { answer: "signed in" } }] },
  ]);
  const result = await runAgentTask({
    task: "log in",
    model,
    browser,
    onStep: (event) => steps.push(event),
  });

  assert.equal(result.ok, true);
  // The handoff tool was offered to the model (onStep is the URL surface).
  assert.ok(model.seen[0].tools.some((tool) => tool.name === "handoff"));
  // The viewer started on demand and the loop blocked on waitForHandoff.
  assert.equal(browser.calls.liveView.length, 1);
  assert.equal(browser.calls.handoffs.length, 1);
  assert.match(browser.calls.handoffs[0].prompt, /Approve the MFA prompt/);
  assert.match(browser.calls.handoffs[0].prompt, /the dashboard loads/);
  // The URL reached the user through onStep.
  const handoffStep = steps.find((event) => event.tool === "handoff");
  assert.equal(handoffStep.url, "http://127.0.0.1:4242/?t=secret");
  // The human's note reached the model, with a re-observe instruction.
  const toolTurn = result.transcript.find((m) => m.role === "tool");
  assert.match(toolTurn.results[0].content, /Human note: approved/);
  assert.match(toolTurn.results[0].content, /re-observe/);
  // The agent started the viewer, so it stopped it (external browser).
  assert.equal(browser.calls.stops, 1);
});

test("a cancelled handoff tells the model the step is blocked", async () => {
  const browser = liveViewBrowser({ handoffResult: { ok: true, action: "cancel", note: "wrong account" } });
  const model = scriptedModel([
    { text: "", toolCalls: [{ id: "h1", name: "handoff", input: { reason: "Approve" } }] },
    { text: "", toolCalls: [{ id: "d1", name: "done", input: { answer: "blocked" } }] },
  ]);
  const result = await runAgentTask({ task: "x", model, browser, onStep: () => {} });
  const toolTurn = result.transcript.find((m) => m.role === "tool");
  assert.match(toolTurn.results[0].content, /cancelled/);
  assert.match(toolTurn.results[0].content, /wrong account/);
  assert.match(toolTurn.results[0].content, /blocked/);
});

test("handoff is not offered without a URL surface or when liveView is false", async () => {
  const silent = liveViewBrowser();
  const model = scriptedModel([{ text: "done", toolCalls: [] }]);
  await runAgentTask({ task: "x", model, browser: silent });
  assert.ok(!model.seen[0].tools.some((tool) => tool.name === "handoff"));

  const disabled = liveViewBrowser();
  const model2 = scriptedModel([{ text: "done", toolCalls: [] }]);
  await runAgentTask({ task: "x", model: model2, browser: disabled, liveView: false, onStep: () => {} });
  assert.ok(!model2.seen[0].tools.some((tool) => tool.name === "handoff"));
  assert.equal(disabled.calls.liveView.length, 0);
});

test("liveView: true starts the viewer before step 1 and stops it at task end", async () => {
  const browser = liveViewBrowser();
  const steps = [];
  const model = scriptedModel([{ text: "all done", toolCalls: [] }]);
  const result = await runAgentTask({
    task: "x",
    model,
    browser,
    liveView: true,
    onStep: (event) => steps.push(event),
  });
  assert.equal(result.ok, true);
  assert.equal(browser.calls.liveView.length, 1);
  assert.equal(steps[0].tool, "liveView");
  assert.equal(steps[0].url, "http://127.0.0.1:4242/?t=secret");
  assert.equal(browser.calls.stops, 1);
  // The system prompt tells the model when to reach for handoff vs ask.
  assert.match(model.seen[0].system, /`handoff` tool/);
  // Mid-session watch without pause is a dedicated tool.
  assert.ok(model.seen[0].tools.some((tool) => tool.name === "live_view"));
  // Live view also offers ask (chat-backed) and freeform guidance.
  assert.ok(model.seen[0].tools.some((tool) => tool.name === "ask"));
  assert.ok(browser.calls.chatPosts.some((line) => /Message the agent/i.test(line.text) || /guidance/i.test(line.text)));
});

test("live_view tool starts mid-task and returns the watch URL without handoff", async () => {
  const browser = liveViewBrowser();
  const steps = [];
  const model = scriptedModel([
    {
      text: "",
      toolCalls: [{ id: "lv1", name: "live_view", input: { action: "start" } }],
    },
    { text: "", toolCalls: [{ id: "d1", name: "done", input: { answer: "watching" } }] },
  ]);
  const result = await runAgentTask({
    task: "show me",
    model,
    browser,
    onStep: (event) => steps.push(event),
  });
  assert.equal(result.ok, true);
  assert.equal(browser.calls.liveView.length, 1);
  assert.equal(browser.calls.handoffs.length, 0);
  const liveStep = steps.find((event) => event.tool === "liveView");
  assert.equal(liveStep.url, "http://127.0.0.1:4242/?t=secret");
  const toolTurn = result.transcript.find((m) => m.role === "tool");
  assert.match(toolTurn.results[0].content, /127\.0\.0\.1:4242/);
  assert.equal(browser.calls.stops, 1);
});

test("liveView reuses a host-owned viewer without re-announcing or stopping it", async () => {
  const browser = liveViewBrowser({
    startLiveViewResult: { alreadyRunning: true },
  });
  const steps = [];
  const model = scriptedModel([{ text: "all done", toolCalls: [] }]);

  const result = await runAgentTask({
    task: "x",
    model,
    browser,
    liveView: true,
    onStep: (event) => steps.push(event),
  });

  assert.equal(result.ok, true);
  assert.equal(browser.calls.liveView.length, 1);
  assert.equal(steps.some((event) => event.tool === "liveView"), false);
  assert.equal(browser.calls.stops, 0);
  assert.ok(browser.calls.chatDrains >= 1);
});

test("live-view chat drains into the transcript between turns", async () => {
  const browser = liveViewBrowser({
    inbox: [{ text: "prefer the API docs tab" }],
  });
  const model = scriptedModel([
    { text: "", toolCalls: [{ id: "b1", name: "browser", input: { code: "return 1", note: "looking" } }] },
    { text: "", toolCalls: [{ id: "d1", name: "done", input: { answer: "found it" } }] },
  ]);
  // Seed inbox after live view starts: drain runs at the start of each model turn.
  // Turn 1 drains empty (inbox set before start is fine — drain on turn 1 picks it up).
  const result = await runAgentTask({
    task: "find the version",
    model,
    browser,
    liveView: true,
    onStep: () => {},
  });
  assert.equal(result.ok, true);
  assert.ok(browser.calls.chatDrains >= 1);
  // Human guidance appears as a user turn before a later model complete.
  const guidance = result.transcript.filter(
    (message) =>
      message.role === "user" &&
      /live view/i.test(message.text || "") &&
      /prefer the API docs tab/i.test(message.text || ""),
  );
  assert.ok(guidance.length >= 1);
  assert.ok(browser.calls.chatPosts.some((line) => line.kind === "browser"));
});

test("ask tool waits on live-view chat when liveView is available", async () => {
  const browser = liveViewBrowser({
    askResult: { ok: true, action: "answer", answer: "account ending 999" },
  });
  const model = scriptedModel([
    {
      text: "",
      toolCalls: [
        {
          id: "a1",
          name: "ask",
          input: { question: "Which account?", options: ["999", "111"] },
        },
      ],
    },
    { text: "", toolCalls: [{ id: "d1", name: "done", input: { answer: "ok" } }] },
  ]);
  const result = await runAgentTask({
    task: "sign in",
    model,
    browser,
    liveView: true,
    onStep: () => {},
  });
  assert.equal(result.ok, true);
  assert.equal(browser.calls.asks.length, 1);
  assert.equal(browser.calls.asks[0].question, "Which account?");
  const toolTurn = result.transcript.find((message) => message.role === "tool");
  assert.match(toolTurn.results[0].content, /account ending 999/);
});

test("ask goes to askUser, not the live-view chat, when the host provides one", async () => {
  // Regression: with both surfaces available the question used to wait in
  // the live-view chat, which the person at the terminal had never opened,
  // while their console showed only a working prompt.
  const browser = liveViewBrowser();
  const asked = [];
  const model = scriptedModel([
    { text: "", toolCalls: [{ id: "a1", name: "ask", input: { question: "Proceed?", options: [] } }] },
    { text: "", toolCalls: [{ id: "d1", name: "done", input: { answer: "ok" } }] },
  ]);
  const result = await runAgentTask({
    task: "sign in",
    model,
    browser,
    liveView: true,
    onStep: () => {},
    askUser: async ({ question }) => {
      asked.push(question);
      return "yes";
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(asked, ["Proceed?"]);
  assert.equal(browser.calls.asks.length, 0);
  const toolTurn = result.transcript.find((message) => message.role === "tool");
  assert.match(toolTurn.results[0].content, /User answered: yes/);
});

// --- Tool schema parity across the three surfaces --------------------------

// Drop the keys a surface layers on top of the shared field schemas, so the
// remainder must match the single source of truth exactly.
function stripKey(properties, key: string) {
  return Object.fromEntries(
    Object.entries<any>(properties).map(([name, def]) => {
      const { [key]: _dropped, ...rest } = def;
      return [name, rest];
    }),
  );
}

test("agent harness tools use the shared parameter schemas verbatim", async () => {
  const model = scriptedModel([{ text: "hi", toolCalls: [] }]);
  await runAgentTask({ task: "x", model, browser: fakeBrowser({ vault: {} }) });
  const tools = Object.fromEntries(model.seen[0].tools.map((tool) => [tool.name, tool.parameters]));

  assert.deepEqual(tools.browser, {
    type: "object",
    properties: browserToolProperties(),
    required: ["code"],
  });
  assert.deepEqual(tools.login, { type: "object", properties: loginToolProperties() });

  // The tool list is resent on every turn of the agent loop, so it is charged
  // once per step, not once per task. Budget set from the 2026-07-25 pass
  // (6,211 → 5,588 collapsed characters) with room for one more field.
  const size = JSON.stringify(model.seen[0].tools).replace(/\s+/g, " ").length;
  assert.ok(size < 6_000, `agent tool list grew to ${size} collapsed characters`);
});

test("MCP tool input schemas match the shared schemas plus the session/default layer", async () => {
  const handlers = _createMcpHandlersForTest({
    browser: { vault: {} },
    server: {},
    downloadPolicy: "deny",
  });
  const listed = await handlers.listTools();
  const byName = Object.fromEntries(listed.tools.map((tool) => [tool.name, tool.inputSchema]));

  // browser (run) tool: shared fields + a session argument, defaults layered.
  const { session: runSession, ...runProps } = byName.browser.properties;
  assert.deepEqual(stripKey(runProps, "default"), browserToolProperties());
  assert.deepEqual(byName.browser.required, ["code"]);
  assert.equal(runSession.default, "default");
  assert.equal(runSession.type, "string");

  // browser_login tool: shared fields + session, submit/generate defaults.
  const { session: loginSession, ...loginProps } = byName.browser_login.properties;
  assert.deepEqual(stripKey(loginProps, "default"), loginToolProperties());
  assert.equal(loginSession.default, "default");
  assert.equal(loginProps.submit.default, false);
  assert.equal(loginProps.generate.default, false);
});

test("Pi tool parameters match the shared schemas plus the strict-validation layer", () => {
  assert.equal(PI_BROWSER_PARAMETERS.additionalProperties, false);
  assert.deepEqual(stripKey(PI_BROWSER_PARAMETERS.properties, "minLength"), browserToolProperties());
  assert.deepEqual(PI_BROWSER_PARAMETERS.required, ["code"]);
  assert.equal(PI_BROWSER_PARAMETERS.properties.code.minLength, 1);

  assert.equal(PI_LOGIN_PARAMETERS.additionalProperties, false);
  assert.deepEqual(stripKey(PI_LOGIN_PARAMETERS.properties, "minLength"), loginToolProperties());
  assert.equal(PI_LOGIN_PARAMETERS.properties.passwordSelector.minLength, 1);
  assert.ok(!PI_LOGIN_PARAMETERS.required?.includes("passwordSelector"));
});

// --- stopReason handling ---------------------------------------------------

test("a response truncated at the output-token limit is not reported as answered", async () => {
  // Anthropic says "max_tokens", OpenAI chat says "length", the Responses API
  // reports an "incomplete" status — all mean the text is a cut fragment.
  for (const stopReason of ["max_tokens", "length", "incomplete"]) {
    const model = scriptedModel([{ text: "partial fragment", toolCalls: [], stopReason }]);
    const result = await runAgentTask({ task: "x", model, browser: fakeBrowser() });
    assert.equal(result.ok, false, `stopReason=${stopReason}`);
    assert.equal(result.reason, "max_tokens", `stopReason=${stopReason}`);
    // The fragment is preserved for inspection, just not reported as success.
    assert.equal(result.answer, "partial fragment");
  }
});

test("a refusal is its own terminal reason, not an answer", async () => {
  for (const stopReason of ["refusal", "content_filter"]) {
    const model = scriptedModel([{ text: "I cannot help with that.", toolCalls: [], stopReason }]);
    const result = await runAgentTask({ task: "x", model, browser: fakeBrowser() });
    assert.equal(result.ok, false, `stopReason=${stopReason}`);
    assert.equal(result.reason, "refusal", `stopReason=${stopReason}`);
  }
});

test("a normal end-of-turn prose answer still reports answered", async () => {
  const model = scriptedModel([{ text: "the answer", toolCalls: [], stopReason: "end_turn" }]);
  const result = await runAgentTask({ task: "x", model, browser: fakeBrowser() });
  assert.equal(result.ok, true);
  assert.equal(result.reason, "answered");
  assert.equal(result.answer, "the answer");
});

// --- Bounded retry around the model call -----------------------------------

// A model that fails with the scripted errors before succeeding.
function flakyModel(errors, response) {
  const calls = [];
  let i = 0;
  return {
    name: "flaky",
    calls,
    async complete(request) {
      calls.push(request);
      if (i < errors.length) throw errors[i++];
      return response;
    },
  };
}

test("runAgentTask retries a transient 429 (honoring Retry-After) and succeeds", async () => {
  // SDK-shaped error: numeric status plus preserved response headers.
  const rateLimited = Object.assign(new Error("rate limited"), {
    status: 429,
    headers: { "retry-after": "1" },
  });
  const model = flakyModel([rateLimited], { text: "recovered answer", toolCalls: [] });
  const started = Date.now();
  const result = await runAgentTask({ task: "x", model, browser: fakeBrowser() });
  assert.equal(result.ok, true);
  assert.equal(result.answer, "recovered answer");
  assert.equal(model.calls.length, 2);
  // The 1s Retry-After hint was honored over the smaller default backoff.
  assert.ok(Date.now() - started >= 900);
});

test("runAgentTask does not retry a non-transient 400 error", async () => {
  // fetch-adapter-shaped error: the status only lives in the message.
  const model = flakyModel([new Error("openai request failed (400): bad request")], {
    text: "never reached",
    toolCalls: [],
  });
  await assert.rejects(
    runAgentTask({ task: "x", model, browser: fakeBrowser() }),
    /request failed \(400\)/,
  );
  assert.equal(model.calls.length, 1);
});

test("runAgentTask caps retry attempts and returns a partial result", async () => {
  const upstream = () => new Error("openai request failed (503): upstream unavailable");
  const model = flakyModel([upstream(), upstream(), upstream(), upstream()], {
    text: "never reached",
    toolCalls: [],
  });
  const result = await runAgentTask({ task: "x", model, browser: fakeBrowser() });
  // Three attempts total, then a partial result instead of a thrown run.
  assert.equal(model.calls.length, 3);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "model_error");
  // The transcript survives so the caller can see how far the task got.
  assert.deepEqual(result.transcript, [{ role: "user", text: "x" }]);
});

test("runAgentTask never retries after the deadline aborts the model call", async () => {
  const calls = [];
  const model = {
    name: "hanging",
    async complete({ signal }) {
      calls.push(1);
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  };
  const result = await runAgentTask({ task: "x", model, browser: fakeBrowser(), maxDurationMs: 200 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "timeout");
  assert.equal(calls.length, 1);
});

// Regression: both of the agent's internal timers were unref'd — the retry
// backoff and the deadline watchdog. The watchdog was the operative bug: when a
// model adapter's promise settles only on abort, that timer is the process's
// last handle, so Node drained the loop and the run exited 0 with no output —
// no timeout, no error, `runAgentTask` never settling. (The backoff unref was
// masked by it, since the watchdog is armed during a pause; it is ref'd now so
// a retry's liveness does not hinge on an unrelated timer.)
//
// This has to run in a real child process. In-process the assertions pass on
// any Node version, because the test runner's own handles hold the loop open;
// only a process doing nothing but the agent run exposes it, which is exactly
// the shape of a short-lived CLI invocation.
function runInChildProcess(name, body) {
  const dir = makeTempDir(`bw-liveness-${name}-`);
  const script = path.join(dir, "run.mjs");
  const agentUrl = JSON.stringify(pathToFileURL(path.resolve("dist/src/agent.js")).href);
  fs.writeFileSync(script, `import { runAgentTask } from ${agentUrl};\n${body}`);

  const { status, stdout, stderr } = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    cwd: path.resolve("."),
    timeout: 30_000,
  });
  assert.equal(status, 0, `child failed: ${stderr}`);
  // The failure mode is a silent exit 0, so empty stdout is the real signal —
  // without this check the test would pass against the very bug it guards.
  assert.notEqual(stdout, "", "child exited early instead of completing the run");
  return JSON.parse(stdout);
}

test("a retry backoff keeps the process alive when it is the only pending work", () => {
  const out = runInChildProcess(
    "retry",
    `let calls = 0;
const model = {
  async complete() {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error("rate limited"), { status: 429 });
    return { text: "recovered", toolCalls: [] };
  },
};
const browser = { async run() { return { ok: true }; }, async close() {} };
const result = await runAgentTask({ task: "x", model, browser });
process.stdout.write(JSON.stringify({ answer: result.answer, calls }));
`,
  );
  assert.deepEqual(out, { answer: "recovered", calls: 2 });
});

test("the deadline watchdog still fires when the model call holds no handles", () => {
  const out = runInChildProcess(
    "deadline",
    `const model = {
  // Settles only on abort, so the watchdog is the process's only live handle.
  async complete({ signal }) {
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  },
};
const browser = { async run() { return { ok: true }; }, async close() {} };
const result = await runAgentTask({ task: "x", model, browser, maxDurationMs: 200 });
process.stdout.write(JSON.stringify({ ok: result.ok, reason: result.reason }));
`,
  );
  assert.deepEqual(out, { ok: false, reason: "timeout" });
});

test("geminiModel adapter and MLX preset resolve and send well-formed requests", async () => {
  let captured: any;
  const fetchImpl = async (url, init) => {
    captured = { url, headers: init.headers, body: JSON.parse(init.body) };
    return {
      ok: true,
      status: 200,
      async json() {
        return { choices: [{ message: { content: "gemini ok" }, finish_reason: "stop" }] };
      },
    };
  };
  const gemini = geminiModel({ apiKey: "gem-secret", fetchImpl });
  assert.equal(gemini.name, "gemini");
  assert.equal(gemini.modelId, "gemini-4-neon");
  const out = await gemini.complete({ system: "s", messages: [{ role: "user", text: "hi" }], tools: [] });
  assert.equal(out.text, "gemini ok");
  assert.equal(captured.url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
  assert.equal(captured.headers.authorization, "Bearer gem-secret");
  assert.equal(captured.body.max_tokens, 16384, "active reasoning effort raises default max_tokens to 16384");
  assert.equal(captured.body.reasoning_effort, "low");

  const resolvedGemini = resolveModel("gemini-4-helium", { apiKey: "gem-secret", fetchImpl });
  assert.equal(resolvedGemini.name, "gemini");
  assert.equal(resolvedGemini.modelId, "gemini-4-helium");
  assert.ok(nativeModelCatalog().some((entry) => entry.source === "gemini" && entry.model === "gemini-4-neon"));

  const mlx = resolveModel("mlx/mlx-community/Qwen4-35B-A3B-4bit");
  assert.equal(mlx.name, "mlx");
  assert.equal(mlx.modelId, "mlx-community/Qwen4-35B-A3B-4bit");
  assert.equal(MODEL_ENDPOINT_PRESETS.mlx.baseURL, "http://127.0.0.1:8080/v1");
  assert.equal(MODEL_ENDPOINT_PRESETS.mlx.requiresApiKey, false);
});

test("reasoning-aware maxTokens scales default budget without overriding explicit maxTokens", async () => {
  const bodies: any[] = [];
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return {
      ok: true,
      status: 200,
      async json() {
        return { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] };
      },
    };
  };
  await openaiModel({ baseURL: "http://127.0.0.1:1/v1", model: "m", fetchImpl }).complete({ system: "s", messages: [], tools: [] });
  await openaiModel({ baseURL: "http://127.0.0.1:1/v1", model: "m", effort: "none", fetchImpl }).complete({ system: "s", messages: [], tools: [] });
  await openaiModel({ baseURL: "http://127.0.0.1:1/v1", model: "m", effort: "high", fetchImpl }).complete({ system: "s", messages: [], tools: [] });
  await openaiModel({ baseURL: "http://127.0.0.1:1/v1", model: "m", effort: "high", maxTokens: 2048, fetchImpl }).complete({ system: "s", messages: [], tools: [] });
  assert.deepEqual(bodies.map((b) => b.max_completion_tokens), [4096, 4096, 16384, 2048]);
});

test("runAgentTask compacts stale older tool observations before tripping context_limit", async () => {
  const bigChunk = "x".repeat(3_500);
  const browser = fakeBrowser({
    runs: [
      { ok: true, result: bigChunk, artifacts: [], durationMs: 2 },
      { ok: true, result: `${bigChunk}-recent-1`, artifacts: [], durationMs: 2 },
      { ok: true, result: `${bigChunk}-recent-2`, artifacts: [], durationMs: 2 },
    ],
  });
  let seenMessagesOnFinalTurn: any[] = [];
  let turn = 0;
  const model = {
    name: "bounded",
    contextWindow: 4_096,
    async complete({ messages }) {
      turn += 1;
      if (turn <= 3) {
        return {
          text: "",
          toolCalls: [{ id: `c${turn}`, name: "browser", input: { code: `return ${turn}` } }],
        };
      }
      seenMessagesOnFinalTurn = messages;
      return { text: "survived compaction", toolCalls: [] };
    },
  };
  const result = await runAgentTask({
    task: "compact older observations",
    model,
    browser,
    maxTranscriptChars: 9_800,
    liveView: false,
  });
  assert.equal(result.ok, true);
  assert.equal(result.answer, "survived compaction");
  const toolTurns = seenMessagesOnFinalTurn.filter((m) => m.role === "tool");
  assert.equal(toolTurns.length, 3);
  assert.match(toolTurns[0].results[0].content, /^\[compacted earlier tool observation/);
  assert.match(toolTurns[1].results[0].content, /recent-1/);
  assert.match(toolTurns[2].results[0].content, /recent-2/);
});
