<!--
Thanks for contributing to @deapi/ai-sdk-provider!
Please complete the checklist below. PRs that change behavior without tests or
that fall outside the current release scope are unlikely to be merged.
-->

## Summary

<!-- What does this PR do and why? -->

## Related issues

<!-- e.g. Closes #123 -->

## Type of change

- [ ] Bug fix
- [ ] New feature
- [ ] Documentation
- [ ] Build / tooling / CI
- [ ] Other

## Checklist

- [ ] **Tests added/updated** for the change (logic is covered; coverage gate stays green).
- [ ] **Gates are green locally:** `tsc` (0 errors), `eslint` (0 errors), `vitest` (all
      passing), and `build` emits `dist/index.{mjs,cjs,d.ts,d.cts}`.
- [ ] **No secrets** committed or logged — no API keys (`sk-dp-…`), tokens, or real
      `responseBody`/`requestBodyValues` in code, tests, fixtures, examples, or snapshots.
- [ ] **Docs updated** where relevant (README / examples / inline docs), and any new claim
      is backed by a test or smoke (no unverified promises).
- [ ] **Scope respected:** change fits the provider surface = **chat, image
      (generation + editing), video, embeddings, speech, transcription** over the
      OpenAI-compatible endpoint, plus the **web search tools** (the only code that
      calls the `/api/v2` native surface). No inpainting (masks), no other `/api/v2`
      endpoints.
- [ ] No hard-coded model slugs or `latest` versions; dependencies remain pinned.

## Notes for reviewers

<!-- Anything reviewers should pay special attention to. -->
