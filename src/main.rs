#![forbid(unsafe_code)]
// Release builds use `panic = "abort"`, so a panic is a SIGABRT that can leave a
// core dump while key material is in memory. Non-test code must not be able to
// panic: no unwrap/expect, no indexing, and no print macros (they panic when
// stdout or stderr cannot be written). tests/cli_no_panic.rs covers the I/O paths.
#![cfg_attr(
    not(test),
    deny(
        clippy::expect_used,
        clippy::indexing_slicing,
        clippy::panic,
        clippy::print_stderr,
        clippy::print_stdout,
        clippy::todo,
        clippy::unimplemented,
        clippy::unreachable,
        clippy::unwrap_used
    )
)]

use age::secrecy::zeroize::Zeroizing;
use clearglass_agent_crypto::{
    SecureResult, decrypt_bytes, encrypt_bytes, generate_identity_pair, read_key_line,
    read_limited, write_new_file,
};
use std::collections::BTreeMap;
use std::env;
use std::fmt;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

const USAGE: &str = r#"ClearGlass Agent Army Secure Runtime

Usage:
  clearglass-secure keygen --identity <FILE> --recipient <FILE>
  clearglass-secure encrypt --recipient <FILE> --input <FILE|-> --output <FILE|->
  clearglass-secure decrypt --identity <FILE> --input <FILE|-> --output <FILE|->

Security behavior:
  * Existing output files are never overwritten.
  * Secret identity and decrypted output files use mode 0600 on Unix.
  * Plaintext is limited to 32 MiB and keys are limited to 16 KiB.
  * '-' reads stdin or writes stdout for pipeline operation.
"#;

fn invalid_input(message: impl Into<String>) -> Box<dyn std::error::Error + Send + Sync> {
    Box::new(io::Error::new(io::ErrorKind::InvalidInput, message.into()))
}

/// Writes an informational line to stderr. Best effort: a full or closed stderr
/// must not turn an operation that already completed into a reported failure.
fn notice(message: fmt::Arguments<'_>) {
    let _ = writeln!(io::stderr().lock(), "{message}");
}

/// Writes the usage text to stdout. Unlike `print!`, a write failure is an
/// error (exit 2), not a panic.
fn print_usage() -> SecureResult<()> {
    let mut stdout = io::stdout().lock();
    stdout
        .write_all(USAGE.as_bytes())
        .and_then(|()| stdout.flush())
        .map_err(|error| {
            Box::new(io::Error::new(
                error.kind(),
                format!("cannot write usage to stdout: {error}"),
            )) as Box<dyn std::error::Error + Send + Sync>
        })
}

/// Collects the arguments after the program name. `env::args()` panics on an
/// argument that is not valid Unicode; this refuses it instead.
fn utf8_args() -> SecureResult<Vec<String>> {
    env::args_os()
        .skip(1)
        .map(|arg| {
            arg.into_string()
                .map_err(|_| invalid_input("arguments must be valid UTF-8"))
        })
        .collect()
}

fn parse_options(args: &[String], allowed: &[&str]) -> SecureResult<BTreeMap<String, String>> {
    if !args.len().is_multiple_of(2) {
        return Err(invalid_input("every option must have a value"));
    }

    let mut options = BTreeMap::new();
    for pair in args.chunks_exact(2) {
        let [flag, value] = pair else {
            return Err(invalid_input("every option must have a value"));
        };
        let name = flag
            .strip_prefix("--")
            .ok_or_else(|| invalid_input(format!("invalid option: {flag}")))?;
        if !allowed.contains(&name) {
            return Err(invalid_input(format!("unsupported option: --{name}")));
        }
        if value.is_empty() {
            return Err(invalid_input(format!("--{name} cannot be empty")));
        }
        if options.insert(name.to_owned(), value.clone()).is_some() {
            return Err(invalid_input(format!("duplicate option: --{name}")));
        }
    }
    Ok(options)
}

fn required<'a>(options: &'a BTreeMap<String, String>, name: &str) -> SecureResult<&'a str> {
    options
        .get(name)
        .map(String::as_str)
        .ok_or_else(|| invalid_input(format!("missing required option: --{name}")))
}

fn read_source(source: &str) -> SecureResult<Vec<u8>> {
    if source == "-" {
        let stdin = io::stdin();
        read_limited(stdin.lock())
    } else {
        read_limited(File::open(source)?)
    }
}

fn write_destination(destination: &str, data: &[u8], private: bool) -> SecureResult<()> {
    if destination == "-" {
        let stdout = io::stdout();
        let mut handle = stdout.lock();
        handle.write_all(data)?;
        handle.flush()?;
        Ok(())
    } else {
        write_new_file(Path::new(destination), data, private)
    }
}

fn keygen(args: &[String]) -> SecureResult<()> {
    let options = parse_options(args, &["identity", "recipient"])?;
    let identity_path = PathBuf::from(required(&options, "identity")?);
    let recipient_path = PathBuf::from(required(&options, "recipient")?);

    if identity_path == Path::new("-") || recipient_path == Path::new("-") {
        return Err(invalid_input(
            "keygen requires file paths; '-' is not accepted",
        ));
    }
    if identity_path == recipient_path {
        return Err(invalid_input(
            "identity and recipient paths must be different",
        ));
    }
    if identity_path.exists() || recipient_path.exists() {
        return Err(invalid_input("refusing to overwrite an existing key file"));
    }

    let (identity, recipient) = generate_identity_pair();
    let identity = Zeroizing::new(identity);
    // Sized up front, so the copy that carries the newline never reallocates and
    // leaves an unwiped copy of the secret behind.
    let mut identity_line = Zeroizing::new(String::with_capacity(identity.len() + 1));
    identity_line.push_str(&identity);
    identity_line.push('\n');
    write_new_file(&recipient_path, format!("{recipient}\n").as_bytes(), false)?;
    if let Err(error) = write_new_file(&identity_path, identity_line.as_bytes(), true) {
        let _ = fs::remove_file(&recipient_path);
        return Err(error);
    }

    notice(format_args!(
        "generated recipient: {}",
        recipient_path.display()
    ));
    notice(format_args!(
        "generated private identity: {}",
        identity_path.display()
    ));
    Ok(())
}

fn encrypt(args: &[String]) -> SecureResult<()> {
    let options = parse_options(args, &["recipient", "input", "output"])?;
    let recipient = read_key_line(Path::new(required(&options, "recipient")?))?;
    let plaintext = Zeroizing::new(read_source(required(&options, "input")?)?);
    let ciphertext = encrypt_bytes(&recipient, &plaintext)?;
    write_destination(required(&options, "output")?, &ciphertext, false)
}

fn decrypt(args: &[String]) -> SecureResult<()> {
    let options = parse_options(args, &["identity", "input", "output"])?;
    let identity = Zeroizing::new(read_key_line(Path::new(required(&options, "identity")?))?);
    let ciphertext = read_source(required(&options, "input")?)?;
    let plaintext = Zeroizing::new(decrypt_bytes(&identity, &ciphertext)?);
    write_destination(required(&options, "output")?, &plaintext, true)
}

fn run() -> SecureResult<()> {
    let args = utf8_args()?;
    let Some((command, rest)) = args.split_first() else {
        return print_usage();
    };

    match command.as_str() {
        "-h" | "--help" => print_usage(),
        "keygen" => keygen(rest),
        "encrypt" => encrypt(rest),
        "decrypt" => decrypt(rest),
        _ => Err(invalid_input(format!(
            "unknown command: {command}\n\n{USAGE}"
        ))),
    }
}

fn main() {
    if let Err(error) = run() {
        // Best effort: when stderr cannot be written, the exit code still
        // reports the failure.
        let _ = writeln!(io::stderr().lock(), "clearglass-secure: {error}");
        std::process::exit(2);
    }
}
