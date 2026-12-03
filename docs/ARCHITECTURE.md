# League Jarvis architecture (checkpoint 0.1)

## Boundaries

The client is split into six independently versioned boundaries:

1. **Capture adapter** — currently a strict fixed loopback Live Client adapter. Future screen/CV or replay adapters can feed the same observation contract. This layer must never imply that a feature is permitted to deliver.
2. **State reconstruction** — normalises observed fields, preserves evidence/source/time, rejects malformed or ambiguous records, and represents missing information explicitly as unknown.
3. **Intelligence** — event detection, combat/world/action-value/counterfactual models, global prior, personal adjustment, calibration and curriculum. Current code only evaluates externally supplied model proposals; no trained model is faked.
4. **Delivery policy** — intervention utility, uncertainty, urgency, interruption cost, rate limits, consent, and product/platform eligibility. Current output is always `speak: false` (shadow record only).
5. **Data/evaluation** — consent-gated bounded local spool, versioned trajectories, replay/offline evaluation, model/data lineage, holdouts, canaries and rollback. Observed actions, Jarvis recommendations and later outcomes are separate fields; outcomes cannot be decision-time inputs. Supabase is reserved for identity, product state and permissions; high-volume telemetry requires a separately selected analytical/object store.
6. **Product shell** — account/onboarding/dashboard/settings surfaces share the same consent and model-status vocabulary. The current shell is static/local and intentionally does not imply an account, subscription, Windows install, or live coaching capability.

## Hot path target

Capture → validate → reconstruct → detect event → read a local model/cache → delivery policy should be measurable as one trace. Cloud calls cannot be required for time-critical decisions. A future Windows release should put the hot path in a native Tauri/Rust host (or a measured Windows-native equivalent), with the web UI disposable during a match.

## Learning safeguards

Observed actions/outcomes, Jarvis proposals, compliance, and counterfactual estimates remain separate datasets. Previous recommendations are never ground truth. Each sample carries patch, schema, feature, model, calibration and dataset versions. Hidden holdouts, calibration checks, stratified evaluation, shadow/canary promotion and rollback are release gates.

## Current platform boundary

Riot's documented Live Client API is useful but incomplete: it does not provide full coordinates, projectile trajectories, wave geometry or live ability-cooldown state in the observed contract. LCU is not treated as a stable supported dependency. No memory reading, injection, anti-cheat bypass, hidden information, input automation, or enemy ultimate tracking is part of the design. Public real-time decision-dictating coaching is not claimed as approved; use-case review is a release gate.

## Scale path

Supabase/Postgres will hold account/auth/permissions/preferences/consent/product metadata/experiments. The trajectory path will later separate ingestion, object/data-lake storage, analytical tables, online state/cache, model registry, training and evaluation. Begin with bounded local data and explicit backpressure to avoid silently turning Postgres into a gameplay firehose.

## Product-control-plane boundary

`supabase/migrations/20260922045145_product_core.sql` is applied only to the dedicated League Jarvis staging project. It stores profiles, purpose-specific consent, bounded aggregate session summaries, model lineage, feature assignments, entitlements and export/deletion requests. It has forced RLS on every public table and no client policy for model registry or feature definitions.

## Release gates

Before enabling any hosted or live-delivery path, require Riot use-case review, Windows resource/latency measurements, real replay evaluation with hidden holdouts, calibration and intervention-fatigue checks, consent/export/deletion verification, signed installer/update testing, threat modeling, backup/restore rehearsal, and staged canary rollback. The current implementation intentionally fails closed at these gates.

## Native host milestone (2026-09-22)

`apps/windows-host` implements a Rust processing host independent of the desktop UI. The native normalizer matches the TypeScript `lcd-v1` state contract; CI checks full-state parity and rejection behavior. Live observation is Windows-only, explicitly consented per launch, fixed to the Game Client loopback endpoint with the documented Riot CA, and bounded in request time, response bytes, session identities and event history. The original observation command emits status; explicit stream commands feed normalized state through a bounded parent pipe to the existing event/intervention engine. Recording, gameplay upload and speech remain disabled. Native replay validates session continuity but does not replace the TypeScript event/intervention engine.

Windows release-build CI and synthetic contract tests are distinct from real League/Vanguard compatibility, performance, and customer release readiness. The host README records the integration decision, source references, public certificate fingerprint and remaining gates.

## Signed-in research runner (2026-09-22)

`apps/coach/account-cli` receives one access token on a parent-owned stdin pipe,
verifies it with the existing account reader, and starts native processing only
with separate per-launch local permission. Identity has a bounded monotonic lease;
background checks never enter per-frame cloud calls. Local sign-out, closed parent
pipe, local permission withdrawal, verification failure, subject switch or lease
expiry terminates that launch. Native receives no account/token data.

Optional training/analytics consent remains independent and no optional purpose
is enabled by account verification. The current account reader includes Auth and
RLS reads; the research refresh cadence is not the final 100k-user control-plane
architecture. A narrowly scoped production authorization endpoint, authenticated
invalidation and capacity/cost testing must precede scaling. Instant remote logout
requires server-side session existence checks; getUser alone does not establish it.
The desktop login broker, secure token refresh/storage and entitlement gate remain
open. These interfaces admit those components without changing game-state contracts.
