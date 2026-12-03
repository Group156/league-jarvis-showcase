# League Jarvis

**A real-time game-state intelligence engine for League of Legends** — a TypeScript + Rust monorepo that reconstructs live match state from Riot's documented Live Client API, detects in-game events, and evaluates coaching interventions in a safe, consent-gated *shadow mode*.

> **Public showcase snapshot** of a private, actively developed repository (development since Sep 2026). Source is shared for review only — see [LICENSE](LICENSE).
>
> Solo project by [Krubel Asrat](https://www.linkedin.com/in/krubel-asrat-668267175/) · under active development · not affiliated with Riot Games

## Highlights

- **Native + TypeScript hybrid architecture.** A Rust observation host (`apps/windows-host`) handles the hot path on Windows; a TypeScript engine handles state reconstruction, event detection and intervention evaluation. CI enforces full **cross-language contract parity** between the Rust and TypeScript normalisers.
- **Deterministic replay.** Recorded or synthetic sessions replay through the exact same pipeline (`npm run replay`), so behaviour is reproducible and testable without a live game.
- **Strict, fail-closed data handling.** Versioned state contracts, explicit "unknown" instead of guessed values, bounded request sizes/latencies, and a consent-gated local spool with atomic writes, duplicate protection and corruption detection.
- **Secure accounts.** Supabase Auth with desktop **PKCE login**, bounded identity leases, and Postgres **row-level security forced on every public table** — verified by executable tenant-isolation tests.
- **Tested.** ~150 test cases across 23 suites, including database migrations and privilege regressions run in an isolated PostgreSQL (PGlite) instance; CI on Linux and Windows.
- **Platform-safe by design.** No memory reading, injection, input automation or anti-cheat interference — only Riot's documented local endpoint.

## Tech stack

TypeScript (Node.js 24, native test runner) · Rust · Supabase (Postgres, Auth, RLS) · PGlite · GitHub Actions · Riot Live Client API

## Architecture

```
Capture (Live Client, loopback TLS)  →  State reconstruction (versioned contracts)
      →  Event detection  →  Intervention evaluation  →  Delivery policy (shadow mode: speak = false)
                                   ↘  Consent-gated local spool  →  Replay & offline evaluation
```

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and [`docs/DATA_MODEL.md`](docs/DATA_MODEL.md) for the full boundary design.

## Quick start

```sh
npm ci --ignore-scripts
npm run test:all     # unit, integration and database tests
npm run replay       # replay a synthetic session through the full pipeline
npm run web:dev      # local product preview
```

## Status

Research build (v0.1). Live coaching delivery is intentionally disabled until Riot use-case review, Windows performance measurements, model calibration and security review are complete — see *Product gates* below.

## Module overview

- `packages/core`: versioned state contracts, strict normalisation, transition detection, replay, and conservative intervention evaluation.
- `packages/telemetry`: consent-gated, purpose-partitioned, bounded local spool with atomic writes, duplicate protection, revocation, and corruption fail-closed behavior.
- `packages/consent`: canonical independent purpose IDs and strict adapters. Call `spool.setConsent(currentTrustedConsent)` explicitly; `enqueue(event)` cannot change consent. Legacy consent arguments reject instead of restoring a revoked grant.
- `packages/product` and `packages/evaluation`: strict account/consent/entitlement contracts plus leakage-resistant offline trajectory and promotion-gate contracts.
- `apps/windows-host`: native Rust read-only observation/replay executable; explicit local-processing consent, bounded fixed-loopback TLS, no uploads or speech. See its README for research limitations and build commands.
- `apps/coach`: supervised native-to-TypeScript state stream, strict protocol validation, event detection and silent intervention evaluation. Optional signed-in runner verifies accounts before native launch and stops on local sign-out/permission withdrawal; see `apps/coach/README.md`. No model proposals, speech, recording or gameplay upload.
- `apps/collector`: fixed loopback Live Client transport (Windows only) plus pseudonymous local capture and replay CLI.
- `apps/inspector`: local-only replay inspector. It contains no remote fetches and clearly labels synthetic/research output.
- `apps/web`: branded browser preview with persisted preview preferences, match/coach/settings surfaces, and a localhost-only development server. Its export/reset controls affect preview preferences only.
- `packages/account` and `apps/api`: optional hosted Auth-verified, user-token account reads through a localhost API. Strict snapshot validation, eight-second request budget, response/concurrency caps, safe errors, and disconnect cancellation; ingestion remains disabled.
- `packages/observability`: bounded in-process counters, gauges, and cumulative latency histograms with PII-resistant labels and series budgets.
- `supabase/migrations`: product-control-plane migrations applied to the dedicated League Jarvis staging project. It deliberately excludes gameplay telemetry firehose tables; every public table has forced RLS.
- `fixtures`: synthetic input for deterministic tests; no real user data.

## Commands

```sh
npm ci --ignore-scripts
npm run test:all
npm run check
npm run replay
npm run inspect
npm run web:dev
npm run api:dev
npm run benchmark
# After building the native release executable (see apps/windows-host/README.md):
npm run coach -- replay fixtures/synthetic-session.json
node scripts/validate-session.mjs --host apps/windows-host/target/release/league-jarvis-host --replay fixtures/synthetic-session.json
```

`capture` requires explicit local-recording consent and a Windows machine running League. It is bounded, writes only an allowlisted pseudonymous representation, and does not upload anything. The web shell is a local product preview; it is not connected to an account provider or cloud backend yet.

`test:db` executes all migrations and privilege/tenant-isolation regressions in an isolated PostgreSQL WebAssembly instance. CI also runs the suite against native PostgreSQL. It does not connect to a hosted Supabase project or emulate hosted Auth/PostgREST.

## Hosted account boundary

The optional local API reads `LJ_SUPABASE_URL` and `LJ_SUPABASE_PUBLISHABLE_KEY` from the environment (`npm run api:dev`). `GET /v1/account` requires the user's bearer token, verified with Supabase Auth; profile and consent rows are read with that same token under RLS. No service credential is required.

## Product gates

The build is not launch-ready. Before any public live-coaching claim, we need Riot-use-case review/approval, Windows performance measurements, real replay evaluation, model calibration, security/privacy review, account/onboarding/billing infrastructure, and deployment/recovery validation. See `docs/ARCHITECTURE.md`.
