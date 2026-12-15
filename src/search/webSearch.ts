// webSearch(query, options) - public web search: Tavily first, Exa as the fallback (Decision 15).
// Self-contained (no imports) so it runs under both Next.js and node --test. Keys come from options or the
// environment (TAVILY_API_KEY, EXA_API_KEY), are sent only in request headers, and never appear in a result,
// an error or a log line. Error text never contains the query, since a query can name a real person.

export type SearchHit = { title: string; url: string; content: string };
export type SearchProvider = "tavily" | "exa";

export type WebSearchResult =
  | { ok: true; provider: SearchProvider; hits: SearchHit[]; fellBack: boolean }
  | { ok: false; error: string };

export type WebSearchCall = {
  provider: SearchProvider;
  /** Tavily credits this call used: 1 for basic, 2 for advanced; 0 for Exa (billed in dollars by Exa). */
  tavilyCredits: number;
};

export type WebSearchOptions = {
  /** Tavily search_depth. "advanced" costs 2 credits per call instead of 1. Default "basic". */
  depth?: "basic" | "advanced";
  /** Results wanted, 1-100 (Tavily accepts up to 20). Default 5. */
  maxResults?: number;
  /** Tavily country name (lowercase, e.g. "singapore"); only boosts, never filters. */
  tavilyCountry?: string;
  /** Exa userLocation: two-letter ISO 3166-1 code (e.g. "SG"). */
  exaCountry?: string;
  tavilyKey?: string;
  exaKey?: string;
  /** Wait before the one retry of a network error or a 5xx. Default 1000. */
  retryDelayMs?: number;
  /** Per-request limit in ms. Default 20000. */
  timeoutMs?: number;
  /** Called after every request that reached a provider and came back OK, so a consumer can count usage. A throw is swallowed. */
  onCall?: (call: WebSearchCall) => void;
  fetchFn?: typeof fetch;
};

type Attempt =
  | { ok: true; hits: SearchHit[] }
  | { ok: false; retryable: boolean; error: string };

const EXA_SNIPPET_CHARS = 1000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A consumer's usage counter may throw (it is often a database write); that must never lose the search result.
function report(onCall: WebSearchOptions["onCall"], c: WebSearchCall): void {
  try { onCall?.(c); } catch { /* the counter's own failure is the counter's to log */ }
}

async function call(
  fetchFn: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
  label: string,
): Promise<{ ok: true; json: any } | { ok: false; retryable: boolean; error: string }> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // Network failure or timeout: transient, worth one retry. The message is the error's name only.
    const name = err instanceof Error ? err.name : "Error";
    return { ok: false, retryable: true, error: `${label} request failed (${name})` };
  }
  if (!res.ok) {
    // Only a server-side failure is retried; auth errors, bad requests, no credits and rate limits fail the
    // same way again immediately, so they go straight to the fallback.
    const tag = await res.json().then((b: any) => (typeof b?.tag === "string" ? ` ${b.tag}` : "")).catch(() => "");
    return { ok: false, retryable: res.status >= 500, error: `${label} request failed (${res.status}${tag})` };
  }
  try {
    return { ok: true, json: await res.json() };
  } catch {
    return { ok: false, retryable: false, error: `${label} returned an unreadable response` };
  }
}

async function tavilyAttempt(query: string, o: Required<Pick<WebSearchOptions, "depth" | "maxResults" | "timeoutMs">> & WebSearchOptions, key: string, fetchFn: typeof fetch): Promise<Attempt> {
  const body: Record<string, unknown> = { query, search_depth: o.depth, max_results: o.maxResults };
  if (o.tavilyCountry) body.country = o.tavilyCountry;
  const r = await call(fetchFn, "https://api.tavily.com/search", { Authorization: `Bearer ${key}` }, body, o.timeoutMs, "Tavily");
  if (!r.ok) return r;
  report(o.onCall, { provider: "tavily", tavilyCredits: o.depth === "advanced" ? 2 : 1 });
  const results: any[] = Array.isArray(r.json?.results) ? r.json.results : [];
  return {
    ok: true,
    hits: results.map((x) => ({ title: String(x?.title ?? ""), url: String(x?.url ?? ""), content: String(x?.content ?? "") })),
  };
}

async function exaAttempt(query: string, o: Required<Pick<WebSearchOptions, "maxResults" | "timeoutMs">> & WebSearchOptions, key: string, fetchFn: typeof fetch): Promise<Attempt> {
  const body: Record<string, unknown> = {
    query,
    type: "auto",
    numResults: o.maxResults,
    contents: { highlights: { maxCharacters: EXA_SNIPPET_CHARS } },
  };
  if (o.exaCountry) body.userLocation = o.exaCountry;
  const r = await call(fetchFn, "https://api.exa.ai/search", { "x-api-key": key }, body, o.timeoutMs, "Exa");
  if (!r.ok) return r;
  report(o.onCall, { provider: "exa", tavilyCredits: 0 });
  const results: any[] = Array.isArray(r.json?.results) ? r.json.results : [];
  return {
    ok: true,
    hits: results.map((x) => {
      const highlights = Array.isArray(x?.highlights) ? x.highlights.filter((h: unknown) => typeof h === "string") : [];
      const text = highlights.length ? highlights.join(" ... ") : String(x?.text ?? "");
      return { title: String(x?.title ?? ""), url: String(x?.url ?? ""), content: text.slice(0, EXA_SNIPPET_CHARS) };
    }),
  };
}

async function withOneRetry(run: () => Promise<Attempt>, delayMs: number): Promise<Attempt> {
  const first = await run();
  if (first.ok || !first.retryable) return first;
  await sleep(delayMs);
  return run();
}

export async function webSearch(query: string, options: WebSearchOptions = {}): Promise<WebSearchResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const o = {
    ...options,
    depth: options.depth ?? "basic",
    maxResults: options.maxResults ?? 5,
    timeoutMs: options.timeoutMs ?? 20000,
  } as const;
  const delayMs = options.retryDelayMs ?? 1000;
  const tavilyKey = options.tavilyKey ?? process.env.TAVILY_API_KEY;
  const exaKey = options.exaKey ?? process.env.EXA_API_KEY;

  let tavilyError = "Tavily key not set";
  if (tavilyKey) {
    const t = await withOneRetry(() => tavilyAttempt(query, o, tavilyKey, fetchFn), delayMs);
    if (t.ok) return { ok: true, provider: "tavily", hits: t.hits, fellBack: false };
    tavilyError = t.error;
  }
  if (!exaKey) return { ok: false, error: tavilyError };

  const e = await withOneRetry(() => exaAttempt(query, o, exaKey, fetchFn), delayMs);
  if (e.ok) return { ok: true, provider: "exa", hits: e.hits, fellBack: true };
  return { ok: false, error: `${tavilyError}; ${e.error}` };
}
