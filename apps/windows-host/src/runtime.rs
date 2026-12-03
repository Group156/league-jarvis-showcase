use crate::normalize::{CaptureContext, IdentityContext, normalize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub const MAX_REPLAY_BYTES: u64 = 8 * 1024 * 1024;
pub const MAX_SAMPLES: usize = 3600;
pub const MAX_PROTOCOL_LINE_BYTES: usize = 2 * 1024 * 1024;
const SAFE_INTEGER: u64 = 9_007_199_254_740_991;

pub fn bounded_json(reader: impl Read, max_bytes: u64) -> Result<Value, String> {
    if max_bytes > MAX_REPLAY_BYTES {
        return Err("invalid input byte budget".into());
    }
    let mut bytes = Vec::new();
    reader
        .take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "input read failed")?;
    if bytes.len() as u64 > max_bytes {
        return Err("input exceeds byte budget".into());
    }
    serde_json::from_slice(&bytes).map_err(|_| "invalid JSON input".into())
}

#[derive(Default)]
struct SessionGuard {
    previous: Option<Value>,
    seen: BTreeMap<u64, Value>,
}
impl SessionGuard {
    fn ingest(&mut self, state: &Value) -> Result<(), String> {
        if let Some(old) = &self.previous {
            for key in ["sessionId", "patch", "featureVersion", "activePlayerId"] {
                if old[key] != state[key] {
                    return Err("session or version boundary changed".into());
                }
            }
            if state["sequence"].as_u64() <= old["sequence"].as_u64()
                || state["capturedAtMs"].as_u64() < old["capturedAtMs"].as_u64()
                || state["gameTimeSeconds"].as_f64() < old["gameTimeSeconds"].as_f64()
            {
                return Err("observation time moved backwards".into());
            }
            let roster = |s: &Value| -> BTreeMap<String, (Value, Value)> {
                s["players"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|p| {
                        (
                            p["id"].as_str().unwrap().to_owned(),
                            (p["champion"].clone(), p["team"].clone()),
                        )
                    })
                    .collect()
            };
            if roster(old) != roster(state) {
                return Err("roster changed; start a new session".into());
            }
        }
        for event in state["events"].as_array().unwrap() {
            let id = event["id"].as_u64().unwrap();
            if self.seen.get(&id).is_some_and(|prior| prior != event) {
                return Err("conflicting event history".into());
            }
        }
        let additional = state["events"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| !self.seen.contains_key(&e["id"].as_u64().unwrap()))
            .count();
        if self.seen.len() + additional > 20000 {
            return Err("session event budget exceeded".into());
        }
        for event in state["events"].as_array().unwrap() {
            self.seen
                .insert(event["id"].as_u64().unwrap(), event.clone());
        }
        self.previous = Some(state.clone());
        Ok(())
    }
}

pub fn replay(input: &Value) -> Result<Value, String> {
    if input["schemaVersion"] != 1 || input["kind"] != "live-client-observations" {
        return Err("unsupported replay schema".into());
    }
    let session = input["sessionId"]
        .as_str()
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 80
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        })
        .ok_or("invalid replay session")?;
    let patch = match input.get("patch").ok_or("missing replay patch")? {
        Value::Null => None,
        Value::String(p) => Some(p.clone()),
        _ => return Err("invalid replay patch".into()),
    };
    let frames = input["frames"]
        .as_array()
        .filter(|a| !a.is_empty() && a.len() <= MAX_SAMPLES)
        .ok_or("invalid replay frame count")?;
    let mut identity = IdentityContext::default();
    let mut guard = SessionGuard::default();
    let mut states = Vec::with_capacity(frames.len());
    let mut normalized_bytes = 0;
    for (sequence, frame) in frames.iter().enumerate() {
        let timestamp = frame["capturedAtMs"]
            .as_u64()
            .filter(|v| *v <= SAFE_INTEGER)
            .ok_or("invalid capture timestamp")?;
        let state = normalize(
            &frame["data"],
            &CaptureContext {
                session_id: session.into(),
                sequence: sequence as u64,
                captured_at_ms: timestamp,
                patch: patch.clone(),
            },
            &mut identity,
        )?;
        guard.ingest(&state)?;
        normalized_bytes += state.to_string().len();
        if normalized_bytes > 16 * 1024 * 1024 {
            return Err("normalized replay exceeds byte budget".into());
        }
        states.push(state);
    }
    Ok(
        json!({"schemaVersion":1,"mode":"shadow","synthetic":input["synthetic"] == true,"frames":states.len(),"states":states,"speak":false,"cloudUpload":false}),
    )
}

#[derive(Clone, Copy)]
pub enum StreamOrigin {
    Replay,
    Live,
}
impl StreamOrigin {
    fn label(self) -> &'static str {
        match self {
            Self::Replay => "replay",
            Self::Live => "live",
        }
    }
}
#[derive(Clone, Copy)]
pub enum EndReason {
    ReplayComplete,
    SampleBudget,
    UserStop,
}
impl EndReason {
    fn label(self) -> &'static str {
        match self {
            Self::ReplayComplete => "replay_complete",
            Self::SampleBudget => "sample_budget",
            Self::UserStop => "user_stop",
        }
    }
}

// Serialize into a bounded buffer first: an over-budget message must not put
// partial gameplay JSON on stdout. The newline counts toward the line budget.
fn protocol_line(message: &Value) -> Result<Vec<u8>, String> {
    struct Buffer(Vec<u8>);
    impl Write for Buffer {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            if bytes.len() > (MAX_PROTOCOL_LINE_BYTES - 1).saturating_sub(self.0.len()) {
                return Err(std::io::Error::other("protocol line exceeds byte budget"));
            }
            self.0.extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut buffer = Buffer(Vec::new());
    serde_json::to_writer(&mut buffer, message).map_err(|_| "protocol line exceeds byte budget")?;
    buffer.0.push(b'\n');
    Ok(buffer.0)
}
fn write_line(writer: &mut impl Write, line: &[u8]) -> Result<(), String> {
    writer.write_all(line).map_err(|_| "output unavailable")?;
    writer.flush().map_err(|_| "output unavailable".into())
}
pub fn write_state(
    writer: &mut impl Write,
    origin: StreamOrigin,
    state: Value,
) -> Result<(), String> {
    let message = json!({"protocolVersion":1,"kind":"state","origin":origin.label(),"state":state});
    write_line(writer, &protocol_line(&message)?)
}
pub fn write_end(
    writer: &mut impl Write,
    origin: StreamOrigin,
    observations: usize,
    reason: EndReason,
) -> Result<(), String> {
    let message = json!({"protocolVersion":1,"kind":"end","origin":origin.label(),"observations":observations,"reason":reason.label(),"speak":false,"cloudUpload":false});
    write_line(writer, &protocol_line(&message)?)
}

/// Validate the complete replay, including every protocol line size, before
/// writing. Invalid input never leaves a plausible partial successful replay.
pub fn replay_stream(input: &Value, writer: &mut impl Write) -> Result<(), String> {
    let result = replay(input)?;
    let states = result["states"]
        .as_array()
        .ok_or("invalid normalized replay")?;
    for state in states {
        protocol_line(
            &json!({"protocolVersion":1,"kind":"state","origin":"replay","state":state}),
        )?;
    }
    for state in states {
        write_state(writer, StreamOrigin::Replay, state.clone())?;
    }
    write_end(
        writer,
        StreamOrigin::Replay,
        states.len(),
        EndReason::ReplayComplete,
    )
}

pub trait Source {
    fn read(&mut self) -> Result<Value, String>;
}
impl Source for crate::transport::LiveClientTransport {
    fn read(&mut self) -> Result<Value, String> {
        crate::transport::LiveClientTransport::read(self)
    }
}

/// One in-flight read, no worker queue, and no persistence. Shutdown suppresses
/// observations returned by an in-flight request after consent is withdrawn.
pub fn observe_states(
    source: &mut impl Source,
    samples: usize,
    session_id: String,
    stop: &AtomicBool,
    mut emit: impl FnMut(Value) -> Result<(), String>,
) -> Result<usize, String> {
    if !(1..=MAX_SAMPLES).contains(&samples) {
        return Err("sample budget must be 1..3600".into());
    }
    let mut identity = IdentityContext::default();
    let mut guard = SessionGuard::default();
    let mut completed = 0;
    for sequence in 0..samples {
        if stop.load(Ordering::SeqCst) {
            break;
        }
        let tick = Instant::now();
        // Conservatively timestamp before acquisition: transport/body/normalization
        // time must count against the downstream observation freshness budget.
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| "system clock before epoch")?
            .as_millis();
        let timestamp = u64::try_from(timestamp).map_err(|_| "system clock overflow")?;
        let data = source.read()?;
        if stop.load(Ordering::SeqCst) {
            break;
        }
        let state = normalize(
            &data,
            &CaptureContext {
                session_id: session_id.clone(),
                sequence: sequence as u64,
                captured_at_ms: timestamp,
                patch: None,
            },
            &mut identity,
        )?;
        guard.ingest(&state)?;
        if stop.load(Ordering::SeqCst) {
            break;
        }
        emit(state)?;
        completed += 1;
        if sequence + 1 == samples {
            break;
        }
        // Minimum one-second start-to-start interval; missed ticks never catch up.
        while tick.elapsed() < Duration::from_secs(1) && !stop.load(Ordering::SeqCst) {
            std::thread::sleep(
                Duration::from_millis(25)
                    .min(Duration::from_secs(1).saturating_sub(tick.elapsed())),
            );
        }
    }
    Ok(completed)
}

/// Preserve the summary-only command without retaining a second capture loop.
pub fn observe(
    source: &mut impl Source,
    samples: usize,
    session_id: String,
    stop: &AtomicBool,
    mut emit: impl FnMut(Value) -> Result<(), String>,
) -> Result<usize, String> {
    observe_states(source, samples, session_id, stop, |state| {
        emit(
            json!({"schemaVersion":1,"status":"observing","sequence":state["sequence"],"gameTimeSeconds":state["gameTimeSeconds"],"players":state["players"].as_array().unwrap().len(),"mode":"shadow","speak":false,"cloudUpload":false,"recording":false}),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Value {
        serde_json::from_str(include_str!("../../../fixtures/synthetic-session.json")).unwrap()
    }
    #[test]
    fn replay_preserves_unknowns_and_rejects_time_reversal() {
        let mut input = fixture();
        let result = replay(&input).unwrap();
        assert_eq!(result["frames"], 4);
        assert_eq!(result["states"][0]["position"]["value"], Value::Null);
        input["frames"][1]["capturedAtMs"] = json!(0);
        assert!(replay(&input).is_err());
    }
    #[test]
    fn bounded_reader_rejects_oversized_and_malformed_inputs() {
        assert!(bounded_json(&b"{} "[..], 2).is_err());
        assert_eq!(bounded_json(&b"{}"[..], 2).unwrap(), json!({}));
        assert!(bounded_json(&b"{"[..], 2).is_err());
    }
    struct FakeSource<'a> {
        calls: usize,
        stop: &'a AtomicBool,
        cancel_on_read: bool,
    }
    impl Source for FakeSource<'_> {
        fn read(&mut self) -> Result<Value, String> {
            self.calls += 1;
            if self.cancel_on_read {
                self.stop.store(true, Ordering::SeqCst);
            }
            Ok(fixture()["frames"][0]["data"].clone())
        }
    }
    #[test]
    fn canceled_and_inflight_canceled_observations_never_emit() {
        for cancel_before in [true, false] {
            let stop = AtomicBool::new(cancel_before);
            let mut source = FakeSource {
                calls: 0,
                stop: &stop,
                cancel_on_read: true,
            };
            let mut emitted = 0;
            assert_eq!(
                observe_states(&mut source, 1, "local-test".into(), &stop, |_| {
                    emitted += 1;
                    Ok(())
                })
                .unwrap(),
                0
            );
            assert_eq!(emitted, 0);
            assert_eq!(source.calls, usize::from(!cancel_before));
        }
    }
    #[test]
    fn single_sample_is_bounded_and_does_not_expose_player_aliases() {
        let stop = AtomicBool::new(false);
        let mut source = FakeSource {
            calls: 0,
            stop: &stop,
            cancel_on_read: false,
        };
        let mut output = Vec::new();
        assert_eq!(
            observe(&mut source, 1, "local-test".into(), &stop, |v| {
                output.push(v);
                Ok(())
            })
            .unwrap(),
            1
        );
        assert_eq!(source.calls, 1);
        assert_eq!(output[0]["recording"], false);
        assert!(output[0].get("players").unwrap().is_number());
        assert!(observe(&mut source, 0, "local-test".into(), &stop, |_| Ok(())).is_err());
    }
    #[test]
    fn replay_stream_has_exact_envelopes_states_and_terminal_count() {
        let input = fixture();
        let expected = replay(&input).unwrap();
        let mut bytes = Vec::new();
        replay_stream(&input, &mut bytes).unwrap();
        let text = String::from_utf8(bytes).unwrap();
        let messages: Vec<Value> = text
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(messages.len(), 5);
        for (index, message) in messages[..4].iter().enumerate() {
            assert_eq!(
                *message,
                json!({"protocolVersion":1,"kind":"state","origin":"replay","state":expected["states"][index]})
            );
        }
        assert_eq!(
            messages[4],
            json!({"protocolVersion":1,"kind":"end","origin":"replay","observations":4,"reason":"replay_complete","speak":false,"cloudUpload":false})
        );
        assert!(text.ends_with('\n'));
    }
    #[test]
    fn invalid_replay_never_emits_partial_messages() {
        let mut input = fixture();
        input["frames"][3]["capturedAtMs"] = json!(0);
        let mut bytes = Vec::new();
        assert!(replay_stream(&input, &mut bytes).is_err());
        assert!(bytes.is_empty());
    }
    #[test]
    fn protocol_line_budget_includes_newline_and_rejects_before_write() {
        // A JSON string adds two quotes, plus the NDJSON newline.
        let exact = Value::String("x".repeat(MAX_PROTOCOL_LINE_BYTES - 3));
        assert_eq!(
            protocol_line(&exact).unwrap().len(),
            MAX_PROTOCOL_LINE_BYTES
        );
        assert!(protocol_line(&Value::String("x".repeat(MAX_PROTOCOL_LINE_BYTES - 2))).is_err());
        let mut bytes = Vec::new();
        assert!(write_state(&mut bytes, StreamOrigin::Live, exact).is_err());
        assert!(bytes.is_empty());
    }
    #[test]
    fn live_stream_emits_normalized_state_with_unknown_patch_and_end() {
        let stop = AtomicBool::new(false);
        let mut source = FakeSource {
            calls: 0,
            stop: &stop,
            cancel_on_read: false,
        };
        let mut bytes = Vec::new();
        let count = observe_states(&mut source, 1, "stream-test".into(), &stop, |state| {
            write_state(&mut bytes, StreamOrigin::Live, state)
        })
        .unwrap();
        write_end(
            &mut bytes,
            StreamOrigin::Live,
            count,
            EndReason::SampleBudget,
        )
        .unwrap();
        let messages: Vec<Value> = std::str::from_utf8(&bytes)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0]["origin"], "live");
        assert_eq!(messages[0]["state"]["patch"], Value::Null);
        assert_eq!(messages[0]["state"]["sequence"], 0);
        assert_eq!(messages[0]["state"]["sessionId"], "stream-test");
        assert!(messages[0]["state"]["players"].is_array());
        assert_eq!(
            messages[1],
            json!({"protocolVersion":1,"kind":"end","origin":"live","observations":1,"reason":"sample_budget","speak":false,"cloudUpload":false})
        );
    }
    #[test]
    fn capture_timestamp_includes_source_acquisition_time() {
        struct TimedSource;
        impl Source for TimedSource {
            fn read(&mut self) -> Result<Value, String> {
                std::thread::sleep(Duration::from_millis(15));
                Ok(fixture()["frames"][0]["data"].clone())
            }
        }
        let stop = AtomicBool::new(false);
        observe_states(&mut TimedSource, 1, "timed-source".into(), &stop, |state| {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_millis();
            assert!(now - u128::from(state["capturedAtMs"].as_u64().unwrap()) >= 10);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn canceled_inflight_stream_emits_only_zero_count_terminal() {
        let stop = AtomicBool::new(false);
        let mut source = FakeSource {
            calls: 0,
            stop: &stop,
            cancel_on_read: true,
        };
        let mut bytes = Vec::new();
        let count = observe_states(&mut source, 1, "stream-test".into(), &stop, |state| {
            write_state(&mut bytes, StreamOrigin::Live, state)
        })
        .unwrap();
        assert!(bytes.is_empty());
        write_end(&mut bytes, StreamOrigin::Live, count, EndReason::UserStop).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"protocolVersion":1,"kind":"end","origin":"live","observations":0,"reason":"user_stop","speak":false,"cloudUpload":false})
        );
    }
}
