# Obsidian Environment Settings Implementation Plan

> **For agentic workers:** Use executing-plans with test-first verification.

**Goal:** Make the Obsidian settings page use environment overrides without storing them in the page configuration.

**Architecture:** Resolve the four public fields on the server with per-field provenance. Expose a public projection even if another field fails validation. Validate settings drafts on the server before the existing revision-checked save; keep credentials separate and bound as an atomic pair.

**Spec:** User-approved design: public fields independently use a nonempty environment value, otherwise existing page/default values. Env-sourced fields are read-only, labelled and omitted from submissions. Env credentials are masked and never mixed with page credentials. Public settings and the credential lifecycle stay separate.

## Global Constraints

No changes to WebDAV behavior, credential origin checks, write gates, DSH deployment, or profile format.

## Review Focus

- Mixed provenance including inactive Obsidian mode, and missing or whitespace-only overrides.
- Invalid overrides must report errors rather than fall back; check the same server rules at save and probe.
- Environment-controlled fields never create dirty state, appear in the patch, or carry credentials in any response.
- An incomplete pair never falls back to page credentials, and a complete pair is read-only.

## Tasks

- [ ] Add failing tests in `test/config.test.mjs`, `test/api.test.mjs`, and `test/client-render.test.mjs` for effective values, save validation/projection and credential masking.
- [ ] Implement public effective resolution in `lib/config.mjs`, use it across status, save validation and probe in `lib/api.mjs`, and leave the existing origin gate in place.
- [ ] Use the status projection in `client.js`; omit overrides from patches and trial submissions, display only credential metadata, and map server errors onto the fields.
- [ ] Document environment precedence in `README.md`; run focused tests, the full suite, syntax checks and MCP smoke tests.
