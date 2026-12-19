import { hasMessageStop } from "./completion.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
const env = Object.fromEntries(
  readFileSync("/run/crap/service.env", "utf8")
    .trim()
    .split("\n")
    .map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i), l.slice(i + 1)];
    }),
);
async function call(
  base,
  key,
  path,
  body,
  method = body === undefined ? "GET" : "POST",
) {
  const r = await fetch(base + path, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw Error(`${path}: ${r.status} ${text.slice(0, 600)}`);
  return JSON.parse(text || "null");
}
const mgmt = (p, b, m) =>
  call("http://proxy:8317", env.MANAGEMENT_KEY, "/v8/management" + p, b, m);
const control = (p, b, m) =>
  call("http://control:8318", env.AFFINITY_CONTROL_TOKEN, p, b, m);
let cfg;
for (let i = 0; i < 60; i++) {
  try {
    cfg = await mgmt("/config");
    break;
  } catch {
    await delay(1000);
  }
}
assert.ok(cfg, "proxy ready");
assert.equal(
  (await mgmt("/credentials")).files.length,
  0,
  "refuse existing credentials",
);
for (const name of ["a", "b"]) {
  const cred = {
    type: "claude",
    email: `fixture-${name}@example.invalid`,
    access_token: `sk-ant-oat01-fixture-${name}`,
    refresh_token: `fixture-refresh-${name}`,
    expired: "2099-01-01T00:00:00Z",
    last_refresh: "2026-01-01T00:00:00Z",
  };
  const res = await fetch(
    `http://proxy:8317/v8/management/credentials?name=fixture-${name}.json`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.MANAGEMENT_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(cred),
    },
  );
  assert.ok(res.ok, `upload ${res.status}`);
}
await delay(2000);
const credentials = (await mgmt("/credentials")).files;
assert.equal(credentials.length, 2);
console.log(
  "Fixture credential types:",
  credentials.map((c) => ({
    kind: c.account_type,
    provider: c.provider,
    runtime: c.runtime_only,
  })),
);
const models = (await mgmt("/credentials/models?name=fixture-a.json")).models;
const model = models.find((m) => m.id.includes("sonnet"))?.id;
assert.ok(model, "Claude model catalog");
const key = cfg.access["api-keys"][0];
async function send(session, extra = {}, options = {}) {
  const r = await fetch("http://gateway:8319/v1/messages?beta=true", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "x-claude-code-session-id": session,
    },
    body: JSON.stringify({
      model,
      max_tokens: 20,
      messages: [{ role: "user", content: "Synthetic fixture only" }],
      ...extra,
    }),
    ...options,
  });
  return r;
}
let ready = false;
for (let i = 0; i < 30; i++) {
  ready = (await fetch("http://gateway:8319/readyz")).ok;
  if (ready) break;
  await delay(1000);
}
assert.ok(ready, "gateway ready");
const initialPolicy = (await control("/state")).policy;
await control(
  "/policy",
  {
    ...initialPolicy,
    minimumRemaining: 5,
    mode: "shadow",
    freshnessSeconds: 31,
    affinitySeconds: 61,
  },
  "PUT",
);
const savedPolicy = (await control("/state")).policy;
assert.equal(savedPolicy.minimumRemaining, 5);
assert.equal(
  savedPolicy.mode,
  initialPolicy.mode,
  "strict policy editing cannot activate legacy shadow mode",
);
assert.equal(savedPolicy.freshnessSeconds, initialPolicy.freshnessSeconds);
assert.equal(savedPolicy.affinitySeconds, initialPolicy.affinitySeconds);
let r = await send("family");
let raw = await r.text();
assert.equal(r.status, 200, raw);
assert.equal(JSON.parse(raw).usage.input_tokens, 10);
r = await send("family", { stream: true });
raw = await r.text();
assert.equal(r.status, 200, raw);
assert.ok(
  hasMessageStop(raw),
  `stream must finish with message_stop: ${raw.slice(0, 4000)}`,
);
const requests = (await (await fetch("http://provider:8080")).json()).filter(
  (c) => c.path.startsWith("/v1/messages"),
);
assert.equal(requests.length, 2, "exactly one upstream call per request");
assert.equal(requests[0].auth, requests[1].auth, "sticky account");
assert.ok(
  requests.every((c) => c.body.model === model),
  "original model",
);
console.log(
  "PASS: compiled plugin, original model, one dispatch per message, streaming and sticky account",
);
const expectedCache5m = "6";
const expectedCache1h = "4";
let state;
for (let i = 0; i < 30; i++) {
  state = await control("/state");
  // The spool delivers usage, journal entries and cache observations independently.
  if (
    state.summary.events === 2 &&
    state.journal.completed === 2 &&
    state.cache.fiveMinute === expectedCache5m &&
    state.cache.oneHour === expectedCache1h
  ) {
    break;
  }
  await delay(500);
}
console.log(
  "Accounting:",
  JSON.stringify({
    summary: state.summary,
    cache: state.cache,
    journal: state.journal,
    coverage: state.coverage,
    quotas: state.quotas.map((q) => ({ windows: q.windows })),
  }),
);
assert.equal(state.summary.events, 2, "one usage record per request");
assert.equal(state.summary.reportedTokens, "84", "correct token totals");
assert.equal(state.journal.admitted, 2, "one admission record per request");
assert.equal(state.cache.fiveMinute, expectedCache5m, "five-minute cache writes");
assert.equal(state.cache.oneHour, expectedCache1h, "one-hour cache writes");
assert.equal(state.policy.mode, "live", "exercise migrated live legacy policy");
const boundAccount = credentials.find((c) =>
  requests[0].auth.includes(
    `fixture-${c.name.includes("fixture-a") ? "a" : "b"}`,
  ),
);
assert.ok(boundAccount, "selected fixture account");
await control("/quotas", {
  accountId: boundAccount.id || boundAccount.name,
  provider: "claude",
  checkedAt: Date.now() - 3600000,
  windows: [{ label: "Weekly window", used: 94 }],
  error: false,
});
await fetch("http://provider:8080", {
  method: "POST",
  body: JSON.stringify({ status: 529 }),
});
r = await send("family");
raw = await r.text();
assert.equal(r.status, 529, raw);
const after = (await (await fetch("http://provider:8080")).json()).filter((c) =>
  c.path.startsWith("/v1/messages"),
);
assert.equal(after.length, 3, "no retry of overload");
assert.equal(after.at(-1).auth, requests[0].auth);
await fetch("http://provider:8080", { method: "POST", body: "{}" });
r = await send("family");
assert.equal(r.status, 200, await r.text());
const next = (await (await fetch("http://provider:8080")).json()).filter((c) =>
  c.path.startsWith("/v1/messages"),
);
assert.equal(
  next.at(-1).auth,
  requests[0].auth,
  "overload does not move family",
);
console.log("PASS: overload returned without replay or account switch");
const account = credentials.find(
  (c) =>
    c.name === `fixture-${requests[0].auth.endsWith("-a") ? "a" : "b"}.json`,
);
assert.ok(account);
// A completed response puts the selected account below reserve. Only the next call moves.
await fetch("http://provider:8080", {
  method: "POST",
  body: JSON.stringify({ used: 0.97 }),
});
r = await send("family");
assert.equal(r.status, 200, await r.text());
await fetch("http://provider:8080", { method: "POST", body: "{}" });
r = await send("child", { parent_session_id: "family" });
assert.equal(r.status, 200, await r.text());
const moved = (await (await fetch("http://provider:8080")).json()).filter((c) =>
  c.path.startsWith("/v1/messages"),
);
assert.notEqual(
  moved.at(-1).auth,
  requests[0].auth,
  "child moves the family before the account reaches zero",
);
await control("/quotas", {
  accountId: account.id,
  provider: "claude",
  checkedAt: Date.now(),
  windows: [{ label: "Weekly window", used: 0 }],
});
r = await send("family");
assert.equal(r.status, 200, await r.text());
const retained = (await (await fetch("http://provider:8080")).json()).filter(
  (c) => c.path.startsWith("/v1/messages"),
);
assert.equal(
  retained.at(-1).auth,
  moved.at(-1).auth,
  "recovery does not pull family back",
);
console.log(
  "PASS: response quota drops below 5%, next request moves whole family, recovery does not pull it back",
);
const count = await fetch("http://gateway:8319/v1/messages/count_tokens", {
  method: "POST",
  headers: {
    "x-api-key": key,
    "content-type": "application/json",
    "x-claude-code-session-id": "family",
  },
  body: JSON.stringify({
    model,
    messages: [{ role: "user", content: "fixture" }],
  }),
});
assert.equal(count.status, 200, await count.clone().text());
assert.equal((await count.json()).input_tokens, 42);
const beforeDirect = (await (await fetch("http://provider:8080")).json())
  .length;
const direct = await fetch("http://proxy:8317/v1/messages", {
  method: "POST",
  headers: { "x-api-key": key, "content-type": "application/json" },
  body: JSON.stringify({
    model,
    max_tokens: 5,
    messages: [{ role: "user", content: "must not reach provider" }],
  }),
});
assert.ok(direct.status >= 400);
await direct.text();
assert.equal(
  (await (await fetch("http://provider:8080")).json()).length,
  beforeDirect,
  "native route cannot bypass grant",
);
await mgmt("/config/plugins/enabled", false, "PUT");
for (let i = 0; i < 30; i++) {
  if (!(await fetch("http://gateway:8319/readyz")).ok) break;
  await delay(200);
}
r = await send("family");
assert.equal(r.status, 503, await r.text());
await mgmt("/config/plugins/enabled", true, "PUT");
for (let i = 0; i < 50; i++) {
  if ((await fetch("http://gateway:8319/readyz")).ok) break;
  await delay(200);
}
r = await send("family");
assert.equal(r.status, 200, await r.text());
console.log(
  "PASS: exact-account token counting, native bypass denied, plugin disable blocks and re-enable recovers",
);
for (const c of credentials)
  await control("/quotas", {
    accountId: c.id,
    provider: "claude",
    checkedAt: Date.now(),
    windows: [
      { label: "Weekly window", used: 100, resetAt: Date.now() + 86400000 },
    ],
  });
r = await send("family");
raw = await r.text();
assert.equal(r.status, 429, raw);
assert.match(raw, /earliest reset/i);
console.log(
  "PASS: all exhausted returns immediate error and reset information",
);
for (const c of credentials)
  await control("/quotas", {
    accountId: c.id,
    provider: "claude",
    checkedAt: Date.now(),
    windows: [{ label: "Weekly window", used: 10 }],
  });
await fetch("http://provider:8080", {
  method: "POST",
  body: JSON.stringify({ hold: true }),
});
const held = await send("family", { stream: true });
assert.equal(held.status, 200);
const reader = held.body.getReader();
const firstChunk = (await reader.read()).value;
assert.ok(firstChunk?.length);
const interrupted = (async () => {
  const decoder = new TextDecoder();
  let text = decoder.decode(firstChunk, { stream: true });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {}
  text += decoder.decode();
  assert.ok(
    !hasMessageStop(text) && !/^event:[ \t]*message_stop[ \t]*\r?$/m.test(text),
    "must not fabricate successful completion",
  );
})();
await mgmt("/config/plugins/enabled", false, "PUT");
await Promise.race([
  interrupted,
  delay(10000).then(() => {
    throw Error("Active stream did not terminate on plugin quiescence");
  }),
]);
await mgmt("/config/plugins/enabled", true, "PUT");
await fetch("http://provider:8080", { method: "POST", body: "{}" });
for (let i = 0; i < 50; i++) {
  if ((await fetch("http://gateway:8319/readyz")).ok) break;
  await delay(200);
}
r = await send("family");
assert.equal(r.status, 200, await r.text());
console.log(
  "PASS: plugin quiescence terminates an active stream and admission recovers",
);

// A 13 MiB request used to exceed the 32 MiB plugin ABI boundary because the
// outer executor serialized both Payload and OriginalRequest as base64.
const largeContent =
  "large-conversation-fixture:" + "x".repeat(13 * 1024 * 1024);
const largeMessages = [{ role: "user", content: largeContent }];
for (const stream of [false, true]) {
  const before = (await (await fetch("http://provider:8080")).json()).length;
  const response = await send("large-family", {
    stream,
    max_tokens: 37,
    messages: largeMessages,
  });
  const text = await response.text();
  assert.equal(response.status, 200, text.slice(0, 600));
  if (stream) assert.ok(hasMessageStop(text));
  else assert.equal(JSON.parse(text).usage.input_tokens, 10);
  const calls = await (await fetch("http://provider:8080")).json();
  assert.equal(
    calls.length,
    before + 1,
    "large request dispatches exactly once",
  );
  const sent = calls.at(-1).body;
  assert.equal(sent.model, model);
  assert.equal(sent.stream, stream);
  assert.equal(
    sent.max_tokens,
    37,
    "routing envelope must not replace output limit",
  );
  const content = sent.messages.at(-1).content;
  const actual =
    typeof content === "string"
      ? content
      : content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");
  // The official executor may prepend its own system reminder. The complete
  // client content must remain intact and appear exactly once after that prefix.
  assert.ok(
    actual.endsWith(largeContent),
    "original conversation must reach provider intact",
  );
  assert.equal(
    actual.indexOf("large-conversation-fixture:"),
    actual.lastIndexOf("large-conversation-fixture:"),
  );
  assert.ok(
    !actual.includes("CRAP execution grant"),
    "routing placeholder must never reach provider",
  );
}
console.log(
  "PASS: large streaming and non-streaming conversations survive plugin dispatch intact",
);

// The host may gzip SSE when the caller negotiates it (v8.0.49+). Test the
// public wire bytes as well as fetch's automatic decoding, without requiring
// older supported hosts to implement compression.
const { request } = await import("node:http");
const { gunzipSync } = await import("node:zlib");
for (const encoding of ["identity", "gzip"]) {
  const wire = await new Promise((resolve, reject) => {
    const req = request(
      "http://gateway:8319/v1/messages",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "Accept-Encoding": encoding,
          "x-claude-code-session-id": "compression-family",
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(
      JSON.stringify({
        model,
        stream: true,
        max_tokens: 20,
        messages: [{ role: "user", content: "Compression fixture" }],
      }),
    );
  });
  assert.equal(wire.status, 200);
  const compressed = wire.body[0] === 0x1f && wire.body[1] === 0x8b;
  assert.equal(
    wire.headers["content-encoding"] === "gzip",
    compressed,
    "compression header must describe wire bytes",
  );
  if (encoding === "identity") assert.equal(compressed, false);
  const text = (compressed ? gunzipSync(wire.body) : wire.body).toString(
    "utf8",
  );
  assert.ok(hasMessageStop(text), "decoded stream must complete");
}
console.log(
  "PASS: identity and gzip-negotiated streams preserve response encoding and completion",
);
