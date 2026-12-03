# League Jarvis native host

A native Rust executable for the Windows processing boundary. It currently offers
bounded, read-only Live Client observation and offline replay normalization. It is
not the finished desktop client, installer or a live coach. The private CI artifact
is an unsigned research binary, not an approved customer download.

```powershell
league-jarvis-host.exe status
league-jarvis-host.exe replay synthetic-session.json
league-jarvis-host.exe observe --consent-local-processing --samples 600
league-jarvis-host.exe replay-stream synthetic-session.json
league-jarvis-host.exe observe-stream --consent-local-processing --samples 600
```

Observation requires Windows with League already running and explicit local
processing consent every launch. Ctrl+C stops observation. It reads one frame at a
time, at most once per second; the `observe` command emits a bounded status summary. The explicit `observe-stream` command emits pseudonymous normalized state over stdout for its parent supervisor. It
writes no gameplay files, sends no cloud requests and produces no spoken advice.
A network/schema/session error stops the process rather than reusing stale state.
`--samples` is 1–3600. This research cadence is not a finalized combat-coaching
latency target.

Replay reads at most 8 MiB and 3600 frames, emits at most 16 MiB of normalized
state payload, and rejects backward time, perspective/roster changes and conflicting
event history. It shares schema `1` / feature contract `lcd-v1` with the TypeScript
core. Unsupported positions and enemy cooldowns stay unknown. Replay does not run
a native intelligence model; the existing TypeScript event/intervention pipeline
remains the reference. Cross-language tests compare complete states and rejection
behavior, including privacy redaction.

## Trust and resource boundaries

The only network destination is
`https://127.0.0.1:2999/liveclientdata/allgamedata`. The client uses the bundled
public Riot CA, with hostname and certificate verification enabled. It disables
proxies, redirects, retries and compression. There is one in-flight request, a
one-second request/body deadline and a 2 MiB body ceiling. Rejected responses never
become state, and errors omit raw payloads. Runtime cancellation also discards
an in-flight response when stop was requested. Windows/Game Client TLS compatibility
still requires testing on a real game installation.

Raw player aliases stay in session memory; output uses ephemeral IDs. Native
normalization commits identity changes only after validation, with caps of 32 IDs
and 256 aliases; session history caps at 20,000 events. These are deliberate stricter
bounds than the original TypeScript normalizer. Current module boundaries allow
future sources and a UI to use the same versioned state contract. No memory access,
input automation, game injection or Vanguard interaction exists.

## Build and verification

Rust 1.98.1 and exact direct crate versions are pinned; commit Cargo.lock. The
Windows build requires the usual MSVC C++ build tools (provided on hosted CI).

```sh
cargo +1.98.1 test --manifest-path apps/windows-host/Cargo.toml --locked
cargo +1.98.1 clippy --manifest-path apps/windows-host/Cargo.toml --locked --all-targets -- -D warnings
cargo +1.98.1 build --manifest-path apps/windows-host/Cargo.toml --locked --release
node scripts/check-native-parity.mjs apps/windows-host/target/release/league-jarvis-host
```

On Windows, pass the `.exe` path to the parity command. CI runs unit tests,
formatting, Clippy, release builds and contract parity on both Ubuntu and Windows.
The parity suite does not connect to League; real-game compatibility, CPU/RAM/FPS
impact and end-to-end latency have not been established by these tests.

## Integration decision

A Rust library plus headless executable keeps the processing boundary independent
of window lifetime and lets CI test it without a game or browser. The existing
architecture's Tauri/WebView2 direction remains a candidate for the desktop shell:
it can reuse the branded web UI without bundling another full browser, but still
needs measured memory cost and secure IPC/capability design. A native Windows UI
remains possible because the host has no Tauri dependency. No performance advantage
is claimed without Windows measurements.

The structured Game Client endpoint provides useful local data but incomplete
state. Higher-fidelity screen/replay adapters need separate evaluation; unsupported
LCU dependencies bring compatibility risk. Acquiring data does not imply Riot
approval for real-time coaching. Registration/use-case review remains a release
gate, alongside signed installation/updates and security/privacy validation.

Primary sources checked 2026-09-22:
[Riot Game Client docs](https://developer.riotgames.com/docs/lol#game-client-api),
[reqwest transport configuration](https://docs.rs/reqwest/0.13.5/reqwest/blocking/struct.ClientBuilder.html),
[Tauri architecture](https://v2.tauri.app/concept/architecture/),
[Windows WebView2](https://v2.tauri.app/reference/webview-versions/).

## Bundled public certificate

`certs/riotgames.pem` was downloaded over verified HTTPS from the root-certificate
link in Riot's official Game Client documentation:
`https://static.developer.riotgames.com/docs/lol/riotgames.pem`.
Its SHA-256 certificate fingerprint is
`CA8C9D325B4CDC464C6C94A585C85E91EC23D40BA5BF3AE2822B951A4A504EA3`,
and its validity ends 2043-11-27. This is a public CA certificate, not a private
key. Git's narrow exception covers only this file. A future certificate rotation
requires reviewing the official source, new fingerprint and compatibility tests;
never work around a failure by disabling TLS verification.

## Supervised intelligence connection

From the repository root with Node 24 and a release host build:

```sh
npm run coach -- replay fixtures/synthetic-session.json
# Windows only, requires League and explicit local processing consent:
npm run coach -- observe --consent-local-processing --samples 600
```

`--host <absolute-or-relative-path>` selects a trusted local research executable;
the supervisor resolves it and launches without a shell, service credentials,
proxy environment or network listener. This developer override is not a signed
binary trust check or a production updater. Direct stream commands output state;
the coach CLI outputs only compact decision/latency summaries, with no identities.
Neither stream mode nor the coach writes recordings or contacts cloud services.

NDJSON protocol version 1 has `state` and `end` envelopes with explicit `live` or
`replay` origin. Each line, including newline, is limited to 2 MiB; the parent
caps total input at 256 MiB and observations at 3600. It uses a contiguous bounded
accumulator, validates every state and rejects unknown fields, forged source
claims, inconsistent sequence/history and incomplete streams. The terminal marker
must match the observation count and reason. Replay validates all input before
emitting any state. Capture time starts before acquisition so request latency
counts toward stale-state rejection.

The existing event detector and intervention engine consume validated state with
an empty proposal list. Silence is mandatory: real observations currently have an
unknown patch and there is no validated coaching model. A frame summary is not a
continuously refreshed live state; `usableUntilMs` bounds its freshness. Replay
uses recorded time; live evaluation uses wall time.

The supervisor enforces a five-second valid-frame watchdog, a bounded total run,
cancellation, and graceful/forced child shutdown. Native stderr is capped and
never relayed. Errors stop processing without restart. Exit and pipe closure are
tracked separately; failed signals cannot recurse, and an unconfirmed stop is
reported explicitly. Windows forceful termination semantics differ from POSIX;
this is a research bridge, not the finished desktop lifecycle.

`node scripts/check-native-coach.mjs <host-path>` checks the real executable against
the TypeScript reference. CI now includes this connection on both OS targets;
local verification does not establish Windows/game-PC performance. Process
semantics reference: [Node 24 child processes](https://nodejs.org/docs/latest-v24.x/api/child_process.html).

## Game-PC measurement harness

The developer harness measures the actual supervised connection without storing
raw gameplay. First exercise the synthetic fixture, then a consented Windows run:

```powershell
pwsh -File scripts/Measure-WindowsSession.ps1 -HostPath C:\jarvis\league-jarvis-host.exe -Replay C:\jarvis\fixtures\synthetic-session.json
pwsh -File scripts/Measure-WindowsSession.ps1 -HostPath C:\jarvis\league-jarvis-host.exe -Samples 60 -ConsentLocalProcessing
```

PowerShell 7 and Node 24 are development prerequisites, not customer installation
requirements. The script finds the repository entry point relative to itself.
It writes one aggregate JSON result to stdout; it does not save a report or upload
anything. Direct cross-platform replay diagnostics are available through
`scripts/validate-session.mjs --host <binary> --replay <fixture>`.

The report distinguishes successful completion, partial stop and failure. Metrics
include observed frame count, p50/p95 core evaluation time, live state age at
evaluation, and live arrival intervals. Intervals over 1500 ms are a diagnostic
count relative to the current one-second research cadence, not a validated product
SLO. Core evaluation excludes JSON decoding and acquisition; live state age is a
separate conservative measurement from before acquisition to evaluation. Replay
has no live freshness/cadence measurements. No report evaluates coaching quality.

Node CPU/RSS metrics cover only the supervisor measurement window. CPU percentage
is relative to one core and may exceed 100% with process threads; memory peaks
are sampled and can miss spikes. The Windows wrapper separately samples native
host CPU and working set. Short-lived replay processes may finish before discovery,
so unavailable native measurements remain null. Neither measurement gives game
FPS impact; that needs a separate controlled game-PC comparison. Instrumentation
adds overhead, including the PowerShell/CIM observer; these are research values,
not a customer performance claim. CPU/RSS definitions follow the
[Node process documentation](https://nodejs.org/docs/latest-v24.x/api/process.html).

The wrapper clears inherited service environment variables and uses literal
argument arrays. It assigns the Node supervisor to a private Windows job with
kill-on-close before releasing an exact, bounded stdin handshake. Child processes
therefore remain owned if the supervisor exits unexpectedly. Deadlines, bounded
output capture and retained handles prevent a hung test from silently becoming
an unbounded background run. This Windows-specific implementation still needs its
new CI smoke test and actual game-PC validation; Linux replay tests are insufficient.

`nativeBinarySha256BeforeRun` identifies the binary as hashed immediately before
the run, not a code-signing check or protection against concurrent file replacement.
Reports omit user aliases, session identifiers, local paths and gameplay histories.
