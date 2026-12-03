# Local coaching runners

`npm run coach -- replay fixtures/synthetic-session.json` remains the offline
research path. `observe` requires Windows, League and explicit local permission.
Neither research path grants access to hosted data, billing or learning services.

The signed-in integration is `npm run coach:account -- --consent-local-processing`
(with optional `--host <native-executable>` and `--samples 600`). It is a developer
entry point for a future desktop login broker, not an interactive login screen.
Live mode is Windows-only; `--replay <fixture>` permits offline integration testing
with a verified account. Replay still requires explicit local permission here.

The parent sets only public backend configuration (`LJ_SUPABASE_URL` and
`LJ_SUPABASE_PUBLISHABLE_KEY`), creates a private stdin pipe and keeps it open. It
writes one NDJSON message with exactly these fields:

```json
{"schemaVersion":1,"kind":"credentials","accessToken":"<access token supplied by the authenticated parent>"}
```

Afterward, the only accepted message is one of:

```json
{"schemaVersion":1,"kind":"sign_out"}
{"schemaVersion":1,"kind":"revoke_local_processing"}
```

Never put credentials in command arguments, environment variables, report files or
chat. The client has no password entry, credential-file fallback or service key.
The pipe accepts at most one credential, a 9 KiB line and 16 KiB total, and requires
initial credentials within ten seconds. Invalid input, EOF or parent cancellation
permanently closes the channel and clears its token reference. Immutable strings
already passed to the Auth transport cannot be guaranteed erased from process RAM.
Refresh/rotation requires a new launch in this research integration; secure desktop
credential storage and a complete login broker are not implemented yet.

The account reader verifies identity with Auth and reads scoped profile/consent
rows using the same user token. A lease retains only the verified subject and
binds the launch to that subject. Token retrieval plus account verification share
an eight-second budget. Background refresh begins 30 seconds after verification
starts; hard expiry is 60 seconds from that start, never response completion.
There is one verification at a time, no failure retry, and no late-result revival.
Monotonic per-frame guards catch expired leases even if timers were delayed.

Native processing requires separate local permission. Declining every optional
cloud purpose is allowed. This runner never uploads gameplay, trains models, records
sessions or speaks, and the identity lease grants no paid entitlement. Account
traffic stays outside the per-frame path; account IDs, profile data and tokens never
reach the native executable. Stdout contains bounded research summaries only.

A provider outage currently stops the signed-in research launch. Thirty-second
three-request refresh is intentionally not a demonstrated production scaling plan:
at 100,000 concurrent sessions it implies roughly 10,000 HTTP requests/second
before login bursts. The production authorization service needs narrower responses,
load testing, cost controls and explicit revocation/availability guarantees. The
pure offline research runner remains separately available; it grants no hosted
capabilities and is not a billing enforcement mechanism.

Local sign-out closes the pipe and stops immediately after invalidation is
processed. Remote sign-out may leave a JWT accepted until expiry; strict guarantees
need server-side session existence checks, not merely another getUser call. Current
provider behavior was checked against [Supabase sessions](https://supabase.com/docs/guides/auth/sessions)
and [getUser](https://supabase.com/docs/reference/javascript/auth-getuser).

`node scripts/check-account-coach.mjs <native-binary>` exercises actual parent
pipes, the production account adapter and the real native replay executable. Only
HTTP responses are deterministic fixtures. This test proves wiring and cancellation,
not hosted login, signup/email, Windows performance or commercial readiness.

The development browser/PKCE coordinator is now in `apps/desktop-login`; see its
README for setup and the remaining hosted-login/Windows verification gates.
