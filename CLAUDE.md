# CLAUDE.md - Andy Project Library

Codebase reference for Claude Code sessions. Update whenever files are added, removed, or significantly changed. Committed to git.

**Personal project - not Sckyroom.** Public repo under Andy's own `andyheng-net` GitHub account.

**Tier 2** (branching rule `~/.claude/branching-staging.md`, set 01/10/2026): branch + PR, merges only on Andy's approval.

## What This Repo Is

A shared, mechanism-only utility library for Andy's personal Next.js projects, created 06/09/2026 after a cross-project review of `andy-namecard-holder` and `andy-property-investment-calculator` found several files independently duplicated byte-for-byte between the two (most concretely `src/lib/supabase/client.ts`/`server.ts` and the `/api/auth/callback` route). Both projects already documented several other files as "ported from" one another by hand, with no mechanism keeping the copies in sync.

Never bundles project-specific data or business logic (no calculator engines, no card-extraction prompts, no scenario types) - only generic auth/Supabase/LLM-provider plumbing that both consumers need identically.

**Public repo, on purpose** - the code here is generic infra (Supabase client init, an auth-gate pattern, LLM 429-retry/response-parsing helpers) with no business data or secrets in it. Being public means a consumer's `npm install` (including on Vercel) needs no deploy key or extra auth setup, unlike Sckyroom's private `sckyroom-project-library`, which needed a per-consumer GitHub deploy key + custom Render build command specifically because it's private.

## Distribution

No npm registry. Consuming repos add it as a git dependency pinned to a tag:
```json
"dependencies": {
  "andy-project-library": "github:andyheng-net/andy-project-library#v1.0.0"
}
```
Pin to a tag, never `main` - each consumer upgrades deliberately, so a library change can't silently ripple into another project's next deploy. Every published version is a brand-new tag; an existing tag is never force-moved or deleted.

**Consumers must add `transpilePackages: ["andy-project-library"]` to `next.config.ts`** - this library ships raw TypeScript source (no build step, `main`/`types` both point at `src/index.ts`), and Next.js does not transpile packages under `node_modules` by default.

## Files In This Repo

```
src/index.ts                     Re-exports everything below.
src/supabase/browserClient.ts    createBrowserSupabaseClient() - browser Supabase client.
src/supabase/serverClient.ts     createServerSupabaseClient() (cookie-based, server) and
                                  createAdminSupabaseClient() (service-role, bypasses RLS). Both
                                  declare an explicit SupabaseClient<any, any, any> return type
                                  (Decision 6) - letting it infer instead leaked
                                  resolveSupabaseSchema()'s plain string return into a non-literal
                                  SchemaName generic that could mismatch a consumer's own
                                  SupabaseClient-typed parameter, and did so live once Decision 5
                                  added an unrelated new file to this repo. Don't remove the
                                  annotations without re-verifying a real next build in both
                                  consumer apps.
src/auth/authProxy.ts            buildAuthProxy(options) - Next.js proxy/middleware factory:
                                  public-path allowlist + Supabase (Google OAuth) session check
                                  against a single GOOGLE_ALLOWED_EMAIL. Takes an optional
                                  additionalSessionCheck callback tried first (e.g. a consumer's
                                  own passkey-issued app session) so a consumer with a second
                                  auth method doesn't need to fork this file. Also exports
                                  DEFAULT_PROXY_MATCHER_CONFIG (identical matcher both consumers
                                  used).
src/auth/callbackHandler.ts      handleGoogleOAuthCallback(req) - the Google OAuth code-exchange
                                  GET handler, re-exported directly as a route's GET.
src/auth/logoutHandler.ts        createLogoutHandler(options?) - returns a POST handler that
                                  signs out of Supabase, then runs an optional onLogout callback
                                  (e.g. a consumer's own extra session-cookie clearing) before
                                  redirecting to /login.
src/llm/parseModelJson.ts        parseModelJson(content) - strips a <think> reasoning block and
                                  markdown code fence before JSON.parse, with a brace-matching
                                  fallback. Shared by both consumers' Groq/SEA-LION callers.
src/llm/rateLimitInfo.ts         readRateLimitInfo(headers) - reads Groq's real
                                  x-ratelimit-reset-tokens/-requests (Go-style duration strings)
                                  or a generic retry-after header (SEA-LION's real 429 shape).
                                  Deliberately has NO Mistral-specific branch - both consumers
                                  have fully removed Mistral (see andy-namecard-holder's
                                  Decision 79); a dead Mistral branch that existed in
                                  namecard-holder's original copy was dropped here, not carried
                                  forward.
src/llm/retryOn429.ts            withRateLimitRetry(call) - retries a 429 or an unusable 2xx
                                  once, waiting the real signaled delay from rateLimitInfo.ts
                                  (clamped 500ms-30s), falling back to a flat 12s guess only when
                                  no signal is available.
src/supabase/schema.ts           resolveSupabaseSchema() (Decision 4) - reads
                                  NEXT_PUBLIC_SUPABASE_SCHEMA, defaults to "public". Wired into all
                                  3 Supabase client factories via db.schema, so a consumer's local
                                  dev can point at a "dev" schema in the SAME Supabase project
                                  instead of hitting production tables - no separate project, no
                                  code changes to table names. Requires the "dev" schema to be
                                  added to that Supabase project's Data API exposed-schema list
                                  first (dashboard-only, per-project, not something this library
                                  can automate for a consumer).
src/llm/sharedRateLimit.ts     acquireSharedLlmSlot(provider, limitPerMinute) (Decision 5) - waits
                                  for a real slot on a provider's account-wide rate limit before a
                                  consumer's own fetch, coordinated via a new
                                  public.llm_shared_rate_limits table + claim_llm_rate_limit_slot
                                  RPC in the Supabase project both consumers share. Exports
                                  SEA_LION_SHARED_LIMIT_PER_MINUTE = 10. Always targets the fixed
                                  "public" schema (never resolveSupabaseSchema()) - see Decision 5
                                  for why. Fails open on any RPC error or after MAX_WAIT_MS
                                  (70s) - never blocks a real call forever.
src/llm/llmCallCounter.ts      installLlmCallCounter({project, failureLog}) (Decision 12, Bug Hunter
                                  M28) once in instrumentation.ts register(): wraps global fetch once
                                  and SAVES each call to an LLM host (env LLM_PROVIDER_HOSTS, else
                                  DEFAULT_LLM_PROVIDER_HOSTS) before handing the untouched response
                                  back, via the bump_llm_api_calls RPC in the schema from
                                  NEXT_PUBLIC_SUPABASE_SCHEMA (public or dev). Row: SGT day, project,
                                  label (claude-code-dev / production / preview / local-dev), provider,
                                  model, outcome (worked / limited / failed). A failed save goes to
                                  failureLog.fail at most once per 24h per instance. Table SQL:
                                  sckyroom-bug-hunter migrations/external/llm_api_calls_public.sql.
src/log/failureLog.ts          createFailureLog({project}) (Decision 7) -> {fail(task, err, {cause,
                                  provider, details}), wrap(task, fn), run(task, fn), flush()}. The
                                  TypeScript twin of sckyroom-project-library's failureLog.js (same
                                  API, same activity_events row shape). Failures only; writes to
                                  activity_events in the shared personal Supabase project (schema
                                  from NEXT_PUBLIC_SUPABASE_SCHEMA, so local dev -> dev), read
                                  nightly by sckyroom-bug-hunter. Never throws, 5s timeout, masks
                                  personal data + secrets, rolls repeats into `count`. Also exports
                                  classifyFailureCause, detectProvider, stackFilesOf,
                                  maskPersonalData, maskSecrets, FAILURE_CAUSES. Self-contained (no
                                  imports) so it runs under both Next.js and node --test.
```

Every file above except `authProxy.ts`'s `DEFAULT_PROXY_MATCHER_CONFIG`, the auth handlers, and the Supabase client factories has a matching `*.test.ts` (`node --test --experimental-strip-types`, Node >=24, run via `npm test`) - added Decision 4, this repo had zero tests before then. `sharedRateLimit.test.ts` only covers its pure `clampWaitMs` boundary math, not `acquireSharedLlmSlot` itself (real Supabase I/O) - verified live instead, see Decision 5. Test files: `src/llm/parseModelJson.test.ts`, `src/llm/rateLimitInfo.test.ts`, `src/llm/retryOn429.test.ts`, `src/llm/sharedRateLimit.test.ts`, `src/supabase/schema.test.ts`, `src/log/failureLog.test.ts`, `src/llm/llmCallCounter.test.ts` (Decision 12, 11 tests), `src/search/webSearch.test.ts` (Decision 15, 17 tests).

src/serviceAuth/serviceAuth.ts  signServiceToken / verifyServiceToken / generateServiceKeyPair / InMemoryReplayStore
src/serviceAuth/serviceAuth.test.ts  its tests
                                  (v1.6.0) - the shared sign-then-encrypt pair for calls between our own services, per
                                  `~/.claude/internal-service-auth.md`: Ed25519 JWS inside an ECDH-ES+A256KW/A256GCM JWE,
                                  pinned algorithms, kid required, iss/aud/iat/exp/jti checked, max 5 min life, 30 s skew,
                                  replay store. Uses `jose` 6.2.13 (exact pin). Failures throw ServiceAuthError (generic
                                  message; callers answer 401 with no detail). First consumer: andy-automated-trader.

src/search/webSearch.ts         webSearch(query, options) (v1.7.0, Decision 15) - public web search: Tavily first, Exa
src/search/webSearch.test.ts     as the fallback (any Tavily failure, incl. no credits or rate limit). Options: depth
                                  (basic 1 credit / advanced 2), maxResults, tavilyCountry ("singapore"), exaCountry
                                  ("SG"), keys (default env TAVILY_API_KEY / EXA_API_KEY), onCall for usage counting.
                                  One retry on a network error or 5xx. Returns {ok, provider, hits[{title,url,content}],
                                  fellBack} or {ok:false,error}; the error never holds a key or the query (a query can
                                  name a real person). No imports, no dependencies. 17 tests, offline (fake fetch).

## Consumers

- `andy-namecard-holder` (`transpilePackages` added, `src/proxy.ts` uses `additionalSessionCheck` for its passkey session)
- `andy-property-investment-calculator` (`transpilePackages` added, no `additionalSessionCheck` - Google OAuth only)

## Other Files In This Repo

- `DECISIONS.md` - decision log.
- `security.md` - risk register + audit log (public-by-design note, tag-immutability rule).
- .github/workflows/test.yml - runs `npm ci` + `npm test` on every PR and push to main; offline, needs no secret (public personal repo, no private dependency) (Decision 10, 13/10/2026).


## Commit Authorship

Andy is author and committer with this repo's own email. No `Co-Authored-By` trailer for Claude; commit messages and PR descriptions end with `Created with Claude`. Applies to new commits only; never rewrite old ones. Rules: `~/.claude/commit-authorship.md`.
