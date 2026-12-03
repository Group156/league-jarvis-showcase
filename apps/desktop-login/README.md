# Desktop email sign-in (development)

The launcher opens a local sign-in page, requests an email link for an existing
account, exchanges its PKCE code in the desktop process, verifies Auth and RLS,
and starts the silent native research runner only with explicit local permission.
No real email delivery or Windows browser launch is verified yet.

## Run after staging Auth configuration

Use Node 24 and a built native host. Configure only the public
`LJ_SUPABASE_URL` and `LJ_SUPABASE_PUBLISHABLE_KEY` values. No access token,
refresh token, password or secret key goes in environment variables or arguments.

On Windows: `npm run desktop:dev -- --consent-local-processing --samples 60`.
The launcher opens the default browser with the Windows shell executable using
an argument array, without a command shell. Stop the launcher with Ctrl+C.
For developer replay use `--replay fixtures/synthetic-session.json --no-open`
in an interactive terminal. The printed local URL is a short-lived launch
capability; do not persist terminal output. Noninteractive URL output is refused.
The existing `coach:account` parent-pipe API remains available; this launcher
runs the account coordinator in process rather than serializing credentials.

Staging must first configure SMTP/magic links and permit only the fixed loopback
callback path `http://127.0.0.1:4322/auth/callback` with its random `state` query.
Verify the provider's query matching behavior with a synthetic account before
sending real links. Do not add broad origin/path wildcards. This milestone has
not changed provider configuration or sent email. Signup is disabled in this
flow; public onboarding, abuse protection and delivery monitoring remain open.

## Boundaries

- Random S256 verifier, state and launch capability per attempt. Loopback IPv4
  only, exact Host/Origin, capability header for email/cancel, no CORS grant.
- One email request and one consumed code per launch; five-minute login lifetime.
  Early callbacks wait for the in-flight email response. Invalid/replayed state
  cannot become a session. Provider requests have one eight-second budget and
  64 KiB responses, no retries, fixed HTTPS destination and public key only.
- Tokens never reach browser APIs, browser storage, native child arguments,
  child environment, report output or credential files. Access tokens remain
  process-memory values only; refresh tokens are discarded. Immutable JS strings
  and fulfilled promises cannot provide guaranteed forensic memory erasure.
- Account verification precedes native startup. Token expiry is checked
  synchronously before native acquisition, every state and completion, as well
  as by a timer. Account leases recheck identity separately. Local stop, browser
  cancellation and revoked local consent abort the active session permanently.
- The completed login clears its login timer; it does not impose five-minute
  coaching sessions. Native sample bounds and credential expiry still apply.
  Closing a browser tab alone is not cancellation; use Cancel or stop launcher.
- Local stop clears active credential references and ends capture. The production
  launcher does not claim server logout/revocation. A bounded provider local-logout
  transport exists and is tested, but strict session revocation, refresh, OS-backed
  credential storage and account management are separate production requirements.
- No voice, uploads, model proposals, paid entitlement or learning activation.
  A sign-in is not permission for telemetry/training, billing or gameplay capture.
- Same-user malicious processes, browser extensions and compromised desktops are
  outside this loopback capability's protection. Signed installation and platform
  security remain launch gates; no anti-cheat compatibility claim follows here.

## Verification

`npm test` exercises PKCE transport, actual loopback HTTP, startup/expiry/cancel
races and account guards. `node scripts/check-desktop-login.mjs <native-executable>`
uses production adapters with fixture provider HTTP and the actual native replay
binary, including the production launcher coordinator and post-login local stop.
No test sends email or establishes real hosted login/game performance. Both
Windows/Linux native CI targets passed this integration in run `35696719501`
(source `e6fb6d57bd625dd95255e7dcd4996a694ca68567`). Cloud browser preview was
blocked at loopback by `ERR_BLOCKED_BY_CLIENT`; no visual pass is claimed.
