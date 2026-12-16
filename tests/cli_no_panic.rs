//! The CLI must report a failure with exit code 2, never panic or abort: not
//! when it cannot write to stdout or stderr (a full disk, a closed pipe), and
//! not on an argument that is not UTF-8. In release builds `panic = "abort"`,
//! so a panic is a SIGABRT that can leave a core dump while key material is in
//! memory.
//!
//! Linux only: `/dev/full` fails every write with ENOSPC.
#![cfg(target_os = "linux")]
#![forbid(unsafe_code)]

use std::ffi::OsStr;
use std::fs::{self, File};
use std::os::unix::ffi::OsStrExt;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_clearglass-secure");

fn full() -> Stdio {
    Stdio::from(
        File::options()
            .write(true)
            .open("/dev/full")
            .expect("open /dev/full"),
    )
}

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("clearglass-secure-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create scratch dir");
    dir
}

fn run(args: &[&str], stdout: Stdio, stderr: Stdio) -> Output {
    Command::new(BIN)
        .args(args)
        .stdin(Stdio::null())
        .stdout(stdout)
        .stderr(stderr)
        .output()
        .expect("run clearglass-secure")
}

fn assert_no_panic(output: &Output) {
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!stderr.contains("panicked"), "process panicked: {stderr}");
    assert_ne!(output.status.code(), Some(101), "panic exit code: {stderr}");
    assert!(
        output.status.code().is_some(),
        "terminated by a signal (abort?): {:?} {stderr}",
        output.status
    );
}

#[test]
fn help_to_a_full_stdout_fails_with_exit_2() {
    let output = run(&["--help"], full(), Stdio::piped());
    assert_no_panic(&output);
    assert_eq!(output.status.code(), Some(2));
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.starts_with("clearglass-secure: "), "{stderr}");
}

#[test]
fn errors_to_a_full_stderr_still_exit_2() {
    let output = run(&["no-such-command"], Stdio::null(), full());
    assert_no_panic(&output);
    assert_eq!(output.status.code(), Some(2));
}

#[test]
fn a_non_utf8_argument_is_refused_with_exit_2() {
    let output = Command::new(BIN)
        .arg("encrypt")
        .arg(OsStr::from_bytes(b"--input\xff"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .expect("run clearglass-secure");
    assert_no_panic(&output);
    assert_eq!(output.status.code(), Some(2));
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("UTF-8"), "{stderr}");
}

#[test]
fn keygen_with_a_full_stderr_still_writes_both_keys() {
    let dir = scratch("keygen-full-stderr");
    let identity = dir.join("agent.identity");
    let recipient = dir.join("agent.recipient");
    let output = run(
        &[
            "keygen",
            "--identity",
            identity.to_str().expect("utf-8 path"),
            "--recipient",
            recipient.to_str().expect("utf-8 path"),
        ],
        Stdio::null(),
        full(),
    );
    assert_no_panic(&output);
    // The keys were written; failing to print the informational lines must not
    // turn a completed keygen into a reported failure.
    assert_eq!(output.status.code(), Some(0));
    assert!(identity.is_file() && recipient.is_file());
    let _ = fs::remove_dir_all(&dir);
}
