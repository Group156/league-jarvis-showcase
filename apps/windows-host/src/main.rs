#![forbid(unsafe_code)]
use league_jarvis_host::{
    runtime::{
        EndReason, MAX_REPLAY_BYTES, MAX_SAMPLES, StreamOrigin, bounded_json, observe,
        observe_states, replay, replay_stream, write_end, write_state,
    },
    transport::LiveClientTransport,
};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{self, Write},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

const RIOT_CA: &[u8] = include_bytes!("../certs/riotgames.pem");
const USAGE: &str = "Use status, replay <file>, replay-stream <file>, observe --consent-local-processing [--samples 600], or observe-stream --consent-local-processing [--samples 600]. Live observation runs only on Windows. No recording, upload or coaching is enabled.";

#[derive(Debug, PartialEq)]
enum Command {
    Status,
    Replay(String),
    ReplayStream(String),
    Observe(usize),
    ObserveStream(usize),
}
fn parse(args: &[String]) -> Result<Command, String> {
    match args.first().map(String::as_str) {
        Some("status") if args.len() == 1 => Ok(Command::Status),
        Some("replay") if args.len() == 2 => Ok(Command::Replay(args[1].clone())),
        Some("replay-stream") if args.len() == 2 => Ok(Command::ReplayStream(args[1].clone())),
        Some("observe" | "observe-stream") => {
            let mut consent = false;
            let mut samples = None;
            let mut index = 1;
            while index < args.len() {
                match args[index].as_str() {
                    "--consent-local-processing" if !consent => {
                        consent = true;
                        index += 1;
                    }
                    "--samples" if samples.is_none() => {
                        let text = args.get(index + 1).ok_or("missing sample budget")?;
                        if !text.bytes().all(|b| b.is_ascii_digit()) {
                            return Err("invalid sample budget".into());
                        }
                        let count = text.parse::<usize>().map_err(|_| "invalid sample budget")?;
                        if !(1..=MAX_SAMPLES).contains(&count) {
                            return Err("sample budget must be 1..3600".into());
                        }
                        samples = Some(count);
                        index += 2;
                    }
                    _ => return Err("unknown or duplicate option".into()),
                }
            }
            if !consent {
                return Err("explicit local processing consent is required".into());
            }
            let samples = samples.unwrap_or(600);
            Ok(if args[0] == "observe-stream" {
                Command::ObserveStream(samples)
            } else {
                Command::Observe(samples)
            })
        }
        _ => Err(USAGE.into()),
    }
}
fn output(value: Value) -> Result<(), String> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &value).map_err(|_| "output unavailable")?;
    writeln!(stdout).map_err(|_| "output unavailable")?;
    stdout.flush().map_err(|_| "output unavailable".into())
}
fn main() {
    if let Err(error) = run() {
        // Errors are controlled static messages/field labels, never raw HTTP data.
        let _ = writeln!(
            io::stderr(),
            "{}",
            json!({"schemaVersion":1,"status":"stopped","error":error,"speak":false,"cloudUpload":false})
        );
        std::process::exit(1);
    }
}
fn run() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let command = parse(&args)?;
    let stream = matches!(
        command,
        Command::ReplayStream(_) | Command::ObserveStream(_)
    );
    match command {
        Command::Status => output(
            json!({"schemaVersion":1,"version":env!("CARGO_PKG_VERSION"),"platform":std::env::consts::OS,"mode":"shadow","liveObservationSupported":cfg!(windows),"recording":false,"cloudUpload":false,"speak":false,"installer":"not_available","readiness":"research"}),
        ),
        Command::Replay(path) | Command::ReplayStream(path) => {
            let file = File::open(path).map_err(|_| "could not open replay")?;
            if !file
                .metadata()
                .map_err(|_| "could not inspect replay")?
                .is_file()
            {
                return Err("replay must be a regular file".into());
            }
            let input = bounded_json(file, MAX_REPLAY_BYTES)?;
            if stream {
                replay_stream(&input, &mut io::stdout().lock())
            } else {
                output(replay(&input)?)
            }
        }
        Command::Observe(samples) | Command::ObserveStream(samples) => {
            if !cfg!(windows) {
                return Err("live observation requires Windows".into());
            }
            let stop = Arc::new(AtomicBool::new(false));
            let signal = Arc::clone(&stop);
            ctrlc::set_handler(move || signal.store(true, Ordering::SeqCst))
                .map_err(|_| "could not install stop handler")?;
            let mut transport = LiveClientTransport::new(RIOT_CA)?;
            if stream {
                let mut stdout = io::stdout().lock();
                let count = observe_states(
                    &mut transport,
                    samples,
                    uuid::Uuid::new_v4().to_string(),
                    &stop,
                    |state| write_state(&mut stdout, StreamOrigin::Live, state),
                )?;
                return write_end(
                    &mut stdout,
                    StreamOrigin::Live,
                    count,
                    if stop.load(Ordering::SeqCst) {
                        EndReason::UserStop
                    } else {
                        EndReason::SampleBudget
                    },
                );
            }
            let count = observe(
                &mut transport,
                samples,
                uuid::Uuid::new_v4().to_string(),
                &stop,
                output,
            )?;
            output(
                json!({"schemaVersion":1,"status":"stopped","observations":count,"reason":if stop.load(Ordering::SeqCst){"user_stop"}else{"sample_budget"},"recording":false,"cloudUpload":false,"speak":false}),
            )
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn args(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }
    #[test]
    fn live_capture_requires_explicit_consent_and_bounded_options() {
        assert!(parse(&args(&["observe"])).is_err());
        assert_eq!(
            parse(&args(&[
                "observe",
                "--consent-local-processing",
                "--samples",
                "1"
            ]))
            .unwrap(),
            Command::Observe(1)
        );
        for options in [
            vec!["--samples", "0"],
            vec!["--samples", "3601"],
            vec!["--samples", "1.5"],
            vec!["--samples"],
            vec!["--url", "https://example.com"],
            vec!["--ca", "arbitrary.pem"],
            vec!["--consent-local-processing"],
            vec!["--samples", "1", "--samples", "2"],
        ] {
            let mut input = vec!["observe", "--consent-local-processing"];
            input.extend(options);
            assert!(parse(&args(&input)).is_err());
        }
    }
    #[test]
    fn command_surface_is_closed() {
        assert_eq!(parse(&args(&["status"])).unwrap(), Command::Status);
        assert!(parse(&args(&["status", "extra"])).is_err());
        assert!(parse(&args(&["replay"])).is_err());
        assert!(parse(&args(&["install"])).is_err());
    }
    #[test]
    fn stream_commands_preserve_explicit_consent_and_closed_options() {
        assert_eq!(
            parse(&args(&["replay-stream", "fixture.json"])).unwrap(),
            Command::ReplayStream("fixture.json".into())
        );
        assert!(parse(&args(&["replay-stream"])).is_err());
        assert!(parse(&args(&["replay-stream", "fixture.json", "extra"])).is_err());
        assert!(parse(&args(&["observe-stream"])).is_err());
        assert_eq!(
            parse(&args(&["observe-stream", "--consent-local-processing"])).unwrap(),
            Command::ObserveStream(600)
        );
        assert_eq!(
            parse(&args(&[
                "observe-stream",
                "--samples",
                "3600",
                "--consent-local-processing"
            ]))
            .unwrap(),
            Command::ObserveStream(3600)
        );
        for options in [
            vec!["--samples", "0"],
            vec!["--samples", "3601"],
            vec!["--samples", "1.5"],
            vec!["--samples", ""],
            vec!["--samples"],
            vec!["--url", "https://example.com"],
            vec!["--ca", "arbitrary.pem"],
            vec!["--consent-local-processing"],
            vec!["--samples", "1", "--samples", "2"],
        ] {
            let mut input = vec!["observe-stream", "--consent-local-processing"];
            input.extend(options);
            assert!(parse(&args(&input)).is_err());
        }
    }
}
