import { test } from "node:test";
import assert from "node:assert/strict";
import { webSearch } from "./webSearch.ts";

type Req = { url: string; headers: Record<string, string>; body: any };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

function fakeFetch(replies: Array<Response | Error>, seen: Req[] = []) {
  let i = 0;
  const fn = (async (url: string, init: any) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const r = replies[Math.min(i++, replies.length - 1)];
    if (r instanceof Error) throw r;
    return r.clone();
  }) as unknown as typeof fetch;
  return fn;
}
const KEYS = { tavilyKey: "tvly-SECRET", exaKey: "exa-SECRET", retryDelayMs: 0 };
const tavilyOk = json(200, { results: [{ title: "T", url: "https://a.example/x", content: "snippet" }] });
const exaOk = json(200, { results: [{ title: "E", url: "https://b.example/y", highlights: ["one", "two"] }] });

test("uses Tavily first and maps its hits", async () => {
  const seen: Req[] = [];
  const r = await webSearch("q", { ...KEYS, fetchFn: fakeFetch([tavilyOk], seen) });
  assert.deepEqual(r, { ok: true, provider: "tavily", hits: [{ title: "T", url: "https://a.example/x", content: "snippet" }], fellBack: false });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://api.tavily.com/search");
  assert.equal(seen[0].headers.Authorization, "Bearer tvly-SECRET");
  assert.deepEqual(seen[0].body, { query: "q", search_depth: "basic", max_results: 5 });
});

test("sends advanced depth, country and result count to Tavily", async () => {
  const seen: Req[] = [];
  await webSearch("q", { ...KEYS, depth: "advanced", maxResults: 10, tavilyCountry: "singapore", fetchFn: fakeFetch([tavilyOk], seen) });
  assert.deepEqual(seen[0].body, { query: "q", search_depth: "advanced", max_results: 10, country: "singapore" });
});

test("an empty Tavily result is a success, not a reason to fall back", async () => {
  const seen: Req[] = [];
  const r = await webSearch("q", { ...KEYS, fetchFn: fakeFetch([json(200, { results: [] })], seen) });
  assert.equal(r.ok && r.provider, "tavily");
  assert.equal(r.ok && r.hits.length, 0);
  assert.equal(seen.length, 1);
});

test("retries a Tavily 5xx once and then succeeds", async () => {
  const seen: Req[] = [];
  const r = await webSearch("q", { ...KEYS, fetchFn: fakeFetch([json(503, {}), tavilyOk], seen) });
  assert.equal(r.ok && r.provider, "tavily");
  assert.equal(seen.length, 2);
});

test("retries a network error once", async () => {
  const seen: Req[] = [];
  const r = await webSearch("q", { ...KEYS, fetchFn: fakeFetch([new Error("boom"), tavilyOk], seen) });
  assert.equal(r.ok && r.provider, "tavily");
  assert.equal(seen.length, 2);
});

test("does not retry a Tavily 401, and falls back to Exa at once", async () => {
  const seen: Req[] = [];
  const r = await webSearch("q", { ...KEYS, exaCountry: "SG", maxResults: 7, fetchFn: fakeFetch([json(401, {}), exaOk], seen) });
  assert.equal(seen.length, 2);
  assert.equal(seen[1].url, "https://api.exa.ai/search");
  assert.equal(seen[1].headers["x-api-key"], "exa-SECRET");
  assert.deepEqual(seen[1].body, {
    query: "q", type: "auto", numResults: 7, contents: { highlights: { maxCharacters: 1000 } }, userLocation: "SG",
  });
  assert.deepEqual(r, { ok: true, provider: "exa", hits: [{ title: "E", url: "https://b.example/y", content: "one ... two" }], fellBack: true });
});

test("falls back to Exa on any other Tavily error, such as a rate limit (429) or a plan limit (432)", async () => {
  for (const status of [429, 432]) {
    const r = await webSearch("q", { ...KEYS, fetchFn: fakeFetch([json(status, {}), exaOk]) });
    assert.equal(r.ok && r.provider, "exa");
  }
});

test("falls back to Exa after a Tavily 5xx that fails twice", async () => {
  const seen: Req[] = [];
  const r = await webSearch("q", { ...KEYS, fetchFn: fakeFetch([json(500, {}), json(500, {}), exaOk], seen) });
  assert.equal(seen.length, 3);
  assert.equal(r.ok && r.fellBack, true);
});

test("Exa falls back to page text when there are no highlights, cut to 1000 characters", async () => {
  const text = "x".repeat(5000);
  const r = await webSearch("q", { ...KEYS, fetchFn: fakeFetch([json(401, {}), json(200, { results: [{ title: "E", url: "u", text }] })]) });
  assert.equal(r.ok && r.hits[0].content.length, 1000);
});

test("fails with a combined error when both providers fail, and the error holds no key or query", async () => {
  const r = await webSearch("Jane Q Public Acme", { ...KEYS, fetchFn: fakeFetch([json(402, { tag: "NO_MORE_CREDITS" })]) });
  assert.equal(r.ok, false);
  const msg = !r.ok ? r.error : "";
  assert.match(msg, /Tavily request failed \(402 NO_MORE_CREDITS\); Exa request failed \(402 NO_MORE_CREDITS\)/);
  assert.doesNotMatch(msg, /SECRET|Jane|Acme/);
});

test("a network error message carries only the error name", async () => {
  const r = await webSearch("q", { ...KEYS, fetchFn: fakeFetch([new Error("https://api.tavily.com/search?q=Jane Bearer tvly-SECRET")]) });
  assert.equal(r.ok, false);
  assert.doesNotMatch(!r.ok ? r.error : "", /SECRET|Jane|tavily\.com/);
});

test("with no Exa key a Tavily failure is returned as an error", async () => {
  const r = await webSearch("q", { tavilyKey: "tvly-SECRET", retryDelayMs: 0, fetchFn: fakeFetch([json(401, {})]) });
  assert.deepEqual(r, { ok: false, error: "Tavily request failed (401)" });
});

test("with no Tavily key it goes straight to Exa", async () => {
  const seen: Req[] = [];
  const r = await webSearch("q", { exaKey: "exa-SECRET", fetchFn: fakeFetch([exaOk], seen) });
  assert.equal(seen.length, 1);
  assert.equal(r.ok && r.provider, "exa");
});

test("with no keys at all it fails without calling anything", async () => {
  const saved = { t: process.env.TAVILY_API_KEY, e: process.env.EXA_API_KEY };
  delete process.env.TAVILY_API_KEY; delete process.env.EXA_API_KEY;
  try {
    const seen: Req[] = [];
    const r = await webSearch("q", { fetchFn: fakeFetch([tavilyOk], seen) });
    assert.deepEqual(r, { ok: false, error: "Tavily key not set" });
    assert.equal(seen.length, 0);
  } finally {
    if (saved.t !== undefined) process.env.TAVILY_API_KEY = saved.t;
    if (saved.e !== undefined) process.env.EXA_API_KEY = saved.e;
  }
});

test("onCall reports Tavily credits: 1 basic, 2 advanced, 0 for Exa, nothing for a failed call", async () => {
  const calls: any[] = [];
  const onCall = (c: any) => calls.push(c);
  await webSearch("q", { ...KEYS, onCall, fetchFn: fakeFetch([tavilyOk]) });
  await webSearch("q", { ...KEYS, onCall, depth: "advanced", fetchFn: fakeFetch([tavilyOk]) });
  await webSearch("q", { ...KEYS, onCall, fetchFn: fakeFetch([json(401, {}), exaOk]) });
  assert.deepEqual(calls, [
    { provider: "tavily", tavilyCredits: 1 },
    { provider: "tavily", tavilyCredits: 2 },
    { provider: "exa", tavilyCredits: 0 },
  ]);
});

test("an unreadable 200 response from Tavily falls back instead of throwing", async () => {
  const r = await webSearch("q", { ...KEYS, fetchFn: fakeFetch([new Response("<html>", { status: 200 }), exaOk]) });
  assert.equal(r.ok && r.provider, "exa");
});

test("a throwing onCall does not lose the search result", async () => {
  const r = await webSearch("q", { ...KEYS, onCall: () => { throw new Error("db down"); }, fetchFn: fakeFetch([tavilyOk]) });
  assert.equal(r.ok && r.provider, "tavily");
});
