# Product data model

Postgres stores bounded account, consent, session-summary, model-lineage, rollout,
entitlement and privacy-request metadata. Raw captures, event streams and training
features require a separate governed analytical/object store. This migration has
not been applied to a hosted project.

## Ownership and privileges

| Table | Purpose | Authenticated client access |
| --- | --- | --- |
| `profiles` | Account profile/onboarding | Read own; update allowlisted profile fields |
| `privacy_consents` | Current purpose-specific consent and monotonic revision | Read own; change only through revision-checked RPC |
| `game_sessions` | Bounded, quarantined game summaries | Read/delete own; insert only for currently granted purposes |
| `model_registry` | Model, patch, calibration and artifact lineage | None |
| `personal_model_profiles` | Per-player/champion model status | Read own |
| `feature_flag_definitions` | Server-owned release flags | None |
| `feature_flag_assignments` | Assigned experiment/flag variant | Read own |
| `entitlements` | Server-owned plan/status | Read own |
| `data_requests` | Export/deletion lifecycle | Read own; request own export/deletion |

All nine tables force RLS. Policies bind ownership to `auth.uid()`. Explicit table
and column privileges remove inherited defaults, including `TRUNCATE`, which RLS
does not cover. Clients cannot set server timestamps, consent revisions, verified
trust, subscription status, model decisions or privacy-request completion.
Private trigger functions live outside the exposed schema, revoke client execution
and use an empty search path with qualified references. The authenticated consent
RPC is an intentionally narrow security-definer boundary; it derives identity
from Auth rather than accepting an owner argument.

## Consent and revocation

The canonical purposes are `local_recording`, `personal_training`,
`global_training`, `diagnostics`, `product_analytics`, `selective_clips`, and
`marketing`. Missing consent denies. No optional purpose implies another; e.g.
personal/global training does not require product analytics. TypeScript defines
the vocabulary in `packages/consent`; database execution tests compare the enum.

`set_consent(purpose, granted, version, expected_revision, source)` is the only
client write path. Revision 0 means no row yet. Every accepted mutation increments
the server-owned revision; mismatch raises SQLSTATE `40001`. A caller must reload
and obtain a fresh explicit user choice before retrying a conflicting grant; do
not silently replace the expected revision and replay it. Retried writes after an
ambiguous network failure must first read the current row. Revocations remain as
denied rows so delete/reinsert cannot reset revision. Account deletion still
cascades these rows. This current-state table is not a complete historical consent
audit log; retention and legal policy need to define that separately. Grant policy
version strings are format-checked but a published-policy registry is not yet
implemented; production must validate the accepted policy against that registry.

Intake and the consent RPC first lock the account profile, then the relevant
consent rows in a consistent order. If revocation commits first, later intake
rejects. If intake commits first, the row can remain in quarantine after revoke;
no claim of retroactive transaction cancellation is made. These are low-volume
metadata operations, not locks on the gameplay hot path.

Session consent booleans select purposes; six server-owned scalar columns record
the actual version/revision for each selected purpose. Unselected snapshots are
null. There is no client-supplied shared policy version. Session identity and
consent snapshots are immutable. Every inserted session is `unverified`, including
its gameplay metrics: accepted storage is not reliable training evidence.

Future validation/materialization/training workers must check current consent AND
recorded revision lineage, exclude revoked/deleted data, and define cancellation
and erasure across derived datasets. A revoke/regrant cannot silently resurrect
older data. Service roles can bypass RLS and therefore require these checks in the
trusted worker, not just client policies. No such worker is enabled yet.

## Executable verification

`npm run test:db` executes the exact migration in isolated PGlite PostgreSQL
(WebAssembly). CI also uses native PostgreSQL via `LJ_TEST_DATABASE_URL`; the test
runner accepts only a loopback host and database named `league_jarvis_test`.
Use a disposable fresh database: the suite creates roles/auth fixtures and does
not attach to real Supabase resources. Native multi-connection tests cover lock
ordering; PGlite cannot establish this property by itself.

Tests cover forced RLS, anonymous denial, cross-tenant isolation, inherited-grant
removal, stale consent writes, revision-reset attempts, forged snapshot/server
columns, independent purposes, quarantine, service-owned entitlements,
privacy-request constraints and account cascades. Auth's SQL boundary is emulated;
GoTrue, PostgREST/JWT handling, hosted role ownership, backup/restore and retention
still need dedicated staging verification before connecting clients.

Primary references used for the access model:
[Supabase RLS](https://supabase.com/docs/guides/database/postgres/row-level-security),
[securing the Data API](https://supabase.com/docs/guides/api/securing-your-api),
[PostgreSQL privileges](https://www.postgresql.org/docs/current/ddl-priv.html), and
[PGlite runtime](https://pglite.dev/docs/).
