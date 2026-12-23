//! A secret key must never reach stdout or stderr, where terminals, CI logs and
//! support tickets keep it. These tests pin that for key generation and for
//! the likely mistakes: a secret key given as the recipient, and a corrupted
//! secret key given as the identity.
//!
//! Linux only, like `cli_no_panic.rs`.
#![cfg(target_os = "linux")]
#![forbid(unsafe_code)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_clearglass-secure");

fn scratch(name: &str) -> PathBuf {
    let dir =
        std::env::temp_dir().join(format!("clearglass-secrets-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create scratch dir");
    dir
}

fn run(args: &[&str]) -> Output {
    Command::new(BIN)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .expect("run clearglass-secure")
}

fn path(p: &Path) -> &str {
    p.to_str().expect("UTF-8 scratch path")
}

struct Keys {
    identity: PathBuf,
    recipient: PathBuf,
    secret: String,
    keygen_output: Output,
}

fn keygen(dir: &Path) -> Keys {
    let identity = dir.join("identity.txt");
    let recipient = dir.join("recipient.txt");
    let keygen_output = run(&[
        "keygen",
        "--identity",
        path(&identity),
        "--recipient",
        path(&recipient),
    ]);
    assert_eq!(keygen_output.status.code(), Some(0), "keygen failed");
    let secret = fs::read_to_string(&identity)
        .expect("read identity")
        .lines()
        .find(|line| line.starts_with("AGE-SECRET-KEY-"))
        .expect("secret key line")
        .to_owned();
    Keys {
        identity,
        recipient,
        secret,
        keygen_output,
    }
}

fn assert_no_key_material(out: &Output, secret: &str) {
    for (stream, bytes) in [("stdout", &out.stdout), ("stderr", &out.stderr)] {
        let text = String::from_utf8_lossy(bytes);
        assert!(!text.contains(secret), "{stream} contains the secret key");
        assert!(
            !text.contains("AGE-SECRET-KEY-"),
            "{stream} contains key material: {text}"
        );
    }
}

#[test]
fn keygen_never_prints_the_secret_key() {
    let dir = scratch("keygen");
    let keys = keygen(&dir);
    assert_no_key_material(&keys.keygen_output, &keys.secret);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn a_secret_key_given_as_the_recipient_is_not_echoed() {
    let dir = scratch("as-recipient");
    let keys = keygen(&dir);
    let input = dir.join("plain.txt");
    fs::write(&input, b"artifact").expect("write input");
    let out = run(&[
        "encrypt",
        "--recipient",
        path(&keys.identity),
        "--input",
        path(&input),
        "--output",
        path(&dir.join("out.age")),
    ]);
    assert_eq!(out.status.code(), Some(2));
    assert_no_key_material(&out, &keys.secret);
    assert!(!dir.join("out.age").exists(), "no output on failure");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn a_corrupted_secret_key_is_not_echoed() {
    let dir = scratch("corrupted");
    let keys = keygen(&dir);
    let input = dir.join("plain.txt");
    fs::write(&input, b"artifact").expect("write input");
    let ciphertext = dir.join("artifact.age");
    let out = run(&[
        "encrypt",
        "--recipient",
        path(&keys.recipient),
        "--input",
        path(&input),
        "--output",
        path(&ciphertext),
    ]);
    assert_eq!(out.status.code(), Some(0), "encrypt failed");

    // Flip one character near the end: still key-shaped, but its checksum fails.
    let mut corrupted = keys.secret.into_bytes();
    let index = corrupted.len() - 5;
    corrupted[index] = if corrupted[index] == b'Q' { b'P' } else { b'Q' };
    let corrupted = String::from_utf8(corrupted).expect("ASCII key");
    let bad_identity = dir.join("bad-identity.txt");
    fs::write(&bad_identity, format!("{corrupted}\n")).expect("write corrupted identity");

    let out = run(&[
        "decrypt",
        "--identity",
        path(&bad_identity),
        "--input",
        path(&ciphertext),
        "--output",
        path(&dir.join("out.txt")),
    ]);
    assert_eq!(out.status.code(), Some(2));
    assert_no_key_material(&out, &corrupted);
    assert!(!dir.join("out.txt").exists(), "no output on failure");
    let _ = fs::remove_dir_all(&dir);
}
