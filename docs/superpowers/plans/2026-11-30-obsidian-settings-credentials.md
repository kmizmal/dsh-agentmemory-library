# Obsidian Settings Credentials Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans in this session; the user requested no subagents. Steps use checkbox syntax.

**Goal:** Support storing, replacing, and removing the Obsidian API Key and bound origin in DSH settings while preserving environment priority and clearly warning when it overrides the page configuration.

**Architecture:** Keep the DSH credential record separate from ordinary config. Resolve one complete credential pair and derive a private generation key for Obsidian backend reuse; use the same resolver for tools and the independent read-only draft probe. Expose a metadata-only settings route under the host connection and same-origin guards.

**Tech Stack:** Node >=24 ESM, `node:test`, DSH Cordis context and `credentials` record provider, existing React client API (no new dependency).

**Spec:** `docs/superpowers/specs/2026-11-30-obsidian-settings-credentials-design.md`.

## Global Constraints

- Preserve local/cloud behavior, stdio environment-only behavior, origin matching, loopback/TLS rules, and env-only HTTP and isolation opt-ins.
- Never mix sources or fall back when either environment value is nonempty and the pair is invalid. API/network/auth failures do not trigger retries with a different source.
- Do not expose Key values, previews, or cache generation IDs; no vault writes, deployment, profile changes, or real credential mutation for this work.
- Reuse the existing isolated worktree and keep its previous edits intact. Only stage reviewed task-owned changes; do not mix prior uncommitted validation changes into the feature commits.

## Review Focus

- Partial or invalid environment pair and a valid stored pair: metadata warning, no fallback (Tasks 1 and 3).
- Key echoed in storage-service exception or injected into a generic route: safe fixed errors and no secret replay (Tasks 1 and 3).
- Browser cross origin including same host with different scheme, missing trusted fence, or misleading media type: no credential mutation (Task 3).
- Token rotation while a write is waiting: await revalidation, recheck retirement and deadline, never send stale PUT (Task 2).
- Environment override on page entry and immediately after saving: persistent warning, distinct from the invalid-override warning (Task 4).

### Task 1: Credential pair and storage

**Files:** Create `lib/obsidian-credentials.mjs`, `test/obsidian-credentials.test.mjs`; modify `lib/obsidian-config.mjs`.

**Interfaces:** `validateObsidianCredentialPair({token, origin}, {allowHttp}) -> {token, origin}`; `environmentObsidianCredential(env) -> {token, origin} | null` (throws `LibraryError` for any invalid present pair); compatible `resolveObsidianConfig(input, env = process.env, settingsPair = null)` selects the env pair before fallback. `createObsidianCredentials({getStore, env = process.env})` returns `readSettings()`, `view()`, `save({token, origin})`, `clear()` (all async). `view()` returns `{source: 'environment'|'settings'|null, environment: 'absent'|'valid'|'invalid', settings: 'unavailable'|'missing'|'stored'|'invalid', origin: string|null, savedOrigin: string|null, writable: boolean}`.

- [x] Add unit tests: only environment is selected when both valid; partial and whitespace/control-containing Key fail with no fallback; safe normalized origin and store metadata contain no Key; saving then clearing round trips one `grant` record; malformed records and thrown errors are sanitized; unavailable store permits environment-only operation.
- [x] Run `node --test test/obsidian-credentials.test.mjs` (red: new interface missing).
- [x] Add pair validation (1–4096 visible ASCII chars, no whitespace; reuse strict origin validator) and one record `dsh-agentmemory-library/obsidian-local-rest-api` with `{kind:'grant', payload:{token, origin}}`. Do not import the optional host service package. Distinguish absent storage from malformed/unreadable records. Use a generic error on provider failures.
- [x] Run `node --test test/obsidian-credentials.test.mjs test/obsidian-http.test.mjs` (green); review task diff. Keep existing mixed-file edits out of any isolated commit.

### Task 2: Runtime integration and safe rotation

**Files:** `lib/backend.mjs`, `lib/obsidian.mjs`, `lib/obsidian-http.mjs`, `lib/write-guard.mjs`, `index.js`; tests in `test/obsidian-backend.test.mjs`, `test/obsidian-write.test.mjs` and host smoke if available.

**Interfaces:** `resolveObsidianForDsh(config, credentials, env = process.env) -> Promise<ResolvedObsidianConfig>` (only read stored pair if no env inputs); `resolveBackendSelection(effective, {credentials, env} = {}) -> Promise<{signature, resolvedObsidian?}>` plus `BackendPool.get(effective, signature, {resolvedObsidian} = {})`. Existing synchronous stdio pool/factory path remains compatible. `makeWriteBeforeSend` accepts an optional async signature resolver and returns either a sync guard or a promise-returning guard.

- [x] Add tests that compare unchanged public settings across stored rotation and removal; compare old/new HTTP outcomes with the fake vault; assert stale instances are retired and rejected async guard or retirement during its wait produces zero PUT. Cover read-only and update-disabled invariants.
- [x] Run `node --test test/obsidian-backend.test.mjs test/obsidian-write.test.mjs` (red: dynamic credentials/async guard missing).
- [x] Pass a single resolved snapshot into the Obsidian constructor. Keep the selection identity private, using process-keyed HMAC over ordinary signature, selected pair/source, and env-only policy. Wire DSH tools to fresh credential selection each operation; use async revalidation for the write guard, then a final synchronous retirement/deadline check immediately before transport. Existing sync guard stays available for existing tests and callers. A changed/invalid selection cancels, not redirects, pending writes.
- [x] Run the Task 2 tests plus `npm run test:mcp` (green); review exact API calls and no stdio host reads.

### Task 3: Credential management routes

**Files:** `lib/api.mjs`, `index.js`, `test/api.test.mjs`.

**Interfaces:** `GET /api/agentmemory-library/obsidian-credentials` returns `{ok:true,...view}`. `POST` same path accepts `{token, origin}`. `POST /api/agentmemory-library/obsidian-credentials/clear` accepts `{confirm:true}`. Both mutations return refreshed metadata; no Key is accepted in generic test/refresh/settings routes. Existing `createApiHandler` takes optional injected credentials adapter and host-aware backend selection, defaulting to env-only without an adapter.

- [x] Add API tests with fake host and network: trusted same-origin save/clear, rejection without fence or same scheme+host, no MIME/confirmation bypass, no Key in body/headers/logs, stored rotation observed by `/test`, conflicting-origin direction receives zero traffic, no vault requests from credential management; false probe is zero-outbound.
- [x] Run `node --test test/api.test.mjs` (red: credential route not found).
- [x] Implement narrow routes, explicit Origin for mutations and browser Origin/Referer for GET, exact request scheme/host from direct socket (no forwarded headers), JSON-only bounded input, fixed safe errors, no-store replies and invalidation of changed pooled Obsidian selection. Use shared resolution in status/refresh and draft probe; do not change other route guards.
- [x] Run `node --test test/api.test.mjs test/obsidian-credentials.test.mjs` (green); review rejection and logs.

### Task 4: UI, documentation, and verification

**Files:** `client.js`, `test/client-render.test.mjs`, `README.md`, `docs/MCP-COMPAT.md`, `scripts/test-dsh-host.mjs` if runtime supports isolated credential tests.

- [x] Add render tests for `type=password`, separate credential controls, successful clearing of typed Key, no ordinary patch or test payload includes Key, nonblocking fixed failure display, persistent override when `environment==='valid' && settings==='stored'`, and distinct invalid environment override. Test confirmation before removal and unavailable store state.
- [x] Run `node --test test/client-render.test.mjs` (red: controls/warnings missing; ensure React runtime present so no skips).
- [x] Add isolated Obsidian-mode credential form state and lifecycle; keep ordinary save/probe separate. Show persistent alert `环境变量正在覆盖配置页保存的凭据；修改页面凭据不会立即生效` and separate invalid-pair/no-fallback alert. Document setup, precedence, rotation, removal, profile/store scope, and stdio behavior.
- [x] Run focused tests, `npm run check`, `npm run test:mcp`, `npm test`, `git diff --check`. Try native host only against an isolated fixture when the host-test dependency is available. Report the already measured five baseline Windows assertions separately if unchanged. Review full diff; no auto-deploy or live credential/note mutation.
