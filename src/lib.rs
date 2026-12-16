//! Memory-safe encryption primitives for ClearGlass agent-army artifacts.
//!
//! The runtime uses the interoperable `age` file format with X25519 recipients.
//! Ciphertexts are authenticated: corrupted or modified data fails decryption.
#![forbid(unsafe_code)]
// This code runs inside clearglass-secure, which aborts on panic in release
// builds, so it follows the same rules as src/main.rs: outside tests, no
// unwrap/expect, no indexing and no print macros.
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

use age::secrecy::ExposeSecret;
use age::secrecy::zeroize::Zeroizing;
use age::x25519;
use std::error::Error;
use std::fmt::{Display, Formatter};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process;

/// Maximum plaintext artifact size accepted by the in-memory CLI path.
pub const MAX_ARTIFACT_BYTES: usize = 32 * 1024 * 1024;
/// Maximum ciphertext stream size, including age format overhead.
pub const MAX_CIPHERTEXT_BYTES: usize = MAX_ARTIFACT_BYTES + 1024 * 1024;
/// Maximum identity or recipient file size.
pub const MAX_KEY_FILE_BYTES: usize = 16 * 1024;

/// Error type returned by the secure runtime.
pub type SecureResult<T> = Result<T, Box<dyn Error + Send + Sync>>;

#[derive(Debug)]
struct SecureRuntimeError(String);

impl Display for SecureRuntimeError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl Error for SecureRuntimeError {}

fn runtime_error(message: impl Into<String>) -> Box<dyn Error + Send + Sync> {
    Box::new(SecureRuntimeError(message.into()))
}

/// Generates an X25519 age identity and its public recipient.
///
/// The first returned string is secret and must never be committed. Hold it in
/// `age::secrecy::zeroize::Zeroizing` so it is wiped when dropped.
///
/// age 0.13 deprecates classic X25519 in favour of its post-quantum
/// `age::pq` keys. Moving to them changes every key and ciphertext format, so
/// it is an owner decision, not part of a dependency patch. Remove this
/// `allow` (and the one on `encrypt_bytes`) when that migration lands, or at
/// once if age removes the X25519 API.
#[allow(deprecated)]
pub fn generate_identity_pair() -> (String, String) {
    let identity = x25519::Identity::generate();
    let secret = identity.to_string();
    (
        secret.expose_secret().to_owned(),
        identity.to_public().to_string(),
    )
}

/// Encrypts bytes to an X25519 age recipient.
///
/// The deprecation allowance is explained on `generate_identity_pair`.
#[allow(deprecated)]
pub fn encrypt_bytes(recipient: &str, plaintext: &[u8]) -> SecureResult<Vec<u8>> {
    if plaintext.len() > MAX_ARTIFACT_BYTES {
        return Err(runtime_error(format!(
            "artifact exceeds {}-byte limit",
            MAX_ARTIFACT_BYTES
        )));
    }

    let recipient: x25519::Recipient = recipient.trim().parse()?;
    Ok(age::encrypt(&recipient, plaintext)?)
}

/// Decrypts an age ciphertext using an X25519 identity.
pub fn decrypt_bytes(identity: &str, ciphertext: &[u8]) -> SecureResult<Vec<u8>> {
    if ciphertext.len() > MAX_CIPHERTEXT_BYTES {
        return Err(runtime_error(format!(
            "ciphertext exceeds {}-byte limit",
            MAX_CIPHERTEXT_BYTES
        )));
    }

    let identity: x25519::Identity = identity.trim().parse()?;
    // A refused plaintext is wiped as it drops; an accepted one moves out unwiped
    // to the caller, which should hold it in `Zeroizing` too.
    let mut plaintext = Zeroizing::new(age::decrypt(&identity, ciphertext)?);
    if plaintext.len() > MAX_ARTIFACT_BYTES {
        return Err(runtime_error(format!(
            "decrypted artifact exceeds {}-byte limit",
            MAX_ARTIFACT_BYTES
        )));
    }
    Ok(std::mem::take(&mut *plaintext))
}

/// Reads at most [`MAX_CIPHERTEXT_BYTES`] from a stream.
pub fn read_limited<R: Read>(reader: R) -> SecureResult<Vec<u8>> {
    let mut data = Vec::new();
    let mut limited = reader.take((MAX_CIPHERTEXT_BYTES + 1) as u64);
    limited.read_to_end(&mut data)?;
    if data.len() > MAX_CIPHERTEXT_BYTES {
        return Err(runtime_error(format!(
            "input exceeds {}-byte limit",
            MAX_CIPHERTEXT_BYTES
        )));
    }
    Ok(data)
}

/// Reads the first non-empty, non-comment key line from a small UTF-8 file.
///
/// The returned line can be a secret key: hold it in `Zeroizing`.
pub fn read_key_line(path: &Path) -> SecureResult<String> {
    let too_large = || {
        runtime_error(format!(
            "key file {} exceeds {}-byte limit",
            path.display(),
            MAX_KEY_FILE_BYTES
        ))
    };
    if fs::metadata(path)?.len() > MAX_KEY_FILE_BYTES as u64 {
        return Err(too_large());
    }

    // The whole file may hold a secret key, so it lives in a buffer that is wiped
    // on drop. The read is bounded because a FIFO or device reports length 0 and
    // may never end, and the buffer is sized up front so it never reallocates and
    // leaves an unwiped copy behind.
    let mut content = Zeroizing::new(Vec::with_capacity(MAX_KEY_FILE_BYTES + 1));
    File::open(path)?
        .take(MAX_KEY_FILE_BYTES as u64 + 1)
        .read_to_end(&mut content)?;
    if content.len() > MAX_KEY_FILE_BYTES {
        return Err(too_large());
    }
    let text = std::str::from_utf8(&content)
        .map_err(|_| runtime_error(format!("key file {} is not valid UTF-8", path.display())))?;
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with('#'))
        .map(str::to_owned)
        .ok_or_else(|| runtime_error(format!("no key found in {}", path.display())))
}

fn parent_directory(path: &Path) -> &Path {
    match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    }
}

fn temporary_path(path: &Path, attempt: u32) -> SecureResult<PathBuf> {
    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| runtime_error("output path must contain a valid UTF-8 file name"))?;
    Ok(parent_directory(path).join(format!(".{file_name}.{}.{}.tmp", process::id(), attempt)))
}

/// Writes a new file without overwriting an existing path.
///
/// Data is written and synced to a temporary file, then linked into place. On Unix,
/// private files are created with mode `0600`; public files use mode `0644` subject
/// to the process umask.
pub fn write_new_file(path: &Path, data: &[u8], private: bool) -> SecureResult<()> {
    if path.as_os_str().is_empty() {
        return Err(runtime_error("output path cannot be empty"));
    }
    if path.exists() {
        return Err(runtime_error(format!(
            "refusing to overwrite existing file: {}",
            path.display()
        )));
    }

    fs::create_dir_all(parent_directory(path))?;

    for attempt in 0..128 {
        let temporary = temporary_path(path, attempt)?;
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);

        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(if private { 0o600 } else { 0o644 });
        }

        let mut file = match options.open(&temporary) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(Box::new(error)),
        };

        if let Err(error) = file.write_all(data).and_then(|_| file.sync_all()) {
            drop(file);
            let _ = fs::remove_file(&temporary);
            return Err(Box::new(error));
        }
        drop(file);

        if let Err(error) = fs::hard_link(&temporary, path) {
            let _ = fs::remove_file(&temporary);
            return Err(Box::new(error));
        }
        if let Err(error) = fs::remove_file(&temporary) {
            return Err(Box::new(error));
        }
        return Ok(());
    }

    Err(runtime_error(
        "unable to allocate a collision-free temporary file",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_identity_round_trips() {
        let (identity, recipient) = generate_identity_pair();
        let plaintext = br#"{"plan_id":"abc123","classification":"confidential"}"#;

        let ciphertext = encrypt_bytes(&recipient, plaintext).expect("encrypt");
        assert_ne!(ciphertext, plaintext);

        let decrypted = decrypt_bytes(&identity, &ciphertext).expect("decrypt");
        assert_eq!(decrypted, plaintext);
    }

    #[test]
    fn wrong_identity_is_rejected() {
        let (_, recipient) = generate_identity_pair();
        let (wrong_identity, _) = generate_identity_pair();
        let ciphertext = encrypt_bytes(&recipient, b"restricted").expect("encrypt");

        assert!(decrypt_bytes(&wrong_identity, &ciphertext).is_err());
    }

    #[test]
    fn modified_ciphertext_is_rejected() {
        let (identity, recipient) = generate_identity_pair();
        let mut ciphertext = encrypt_bytes(&recipient, b"integrity protected").expect("encrypt");
        let index = ciphertext.len() - 1;
        ciphertext[index] ^= 0x01;

        assert!(decrypt_bytes(&identity, &ciphertext).is_err());
    }

    #[test]
    fn generated_keys_use_age_formats() {
        let (identity, recipient) = generate_identity_pair();
        assert!(identity.starts_with("AGE-SECRET-KEY-"));
        assert!(recipient.starts_with("age1"));
    }

    #[test]
    fn oversized_plaintext_fails_closed() {
        let (_, recipient) = generate_identity_pair();
        let oversized = vec![0_u8; MAX_ARTIFACT_BYTES + 1];
        assert!(encrypt_bytes(&recipient, &oversized).is_err());
    }

    /// Pins the runtime to X25519 recipients only.
    ///
    /// This test once held up the RUSTSEC-2026-0387 exception (crypto-bigint 0.5
    /// via p256). age 0.13 pulls the patched crypto-bigint 0.7, so the exception
    /// is gone, but the premise still matters: the `legacy` feature also enables
    /// `age::tag` (P-256) recipients, and this runtime must keep refusing them.
    /// The fixture is a well-formed bech32 `age1tag` recipient whose payload is
    /// the compressed P-256 generator point, so it is refused for its type, not
    /// for a malformed encoding.
    #[test]
    fn p256_tag_recipients_are_refused() {
        const P256_TAG_RECIPIENT: &str =
            "age1tag1qd43050juykyy3lchnnw2caygre8wqmasyk7kvaq7jsnj3wcnrpfvt5hxye";
        assert!(encrypt_bytes(P256_TAG_RECIPIENT, b"restricted").is_err());
    }

    fn scratch_file(name: &str, contents: &[u8]) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("clearglass-lib-{name}-{}", process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create scratch dir");
        let path = dir.join("key.txt");
        fs::write(&path, contents).expect("write key file");
        path
    }

    fn remove_scratch(path: &Path) {
        if let Some(dir) = path.parent() {
            let _ = fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn key_line_skips_comments_and_blank_lines() {
        let path = scratch_file("comments", b"# created: now\n\n  age1example  \nsecond\n");
        assert_eq!(read_key_line(&path).expect("key line"), "age1example");
        let empty = scratch_file("empty", b"# only a comment\n\n");
        assert!(read_key_line(&empty).is_err());
        remove_scratch(&path);
        remove_scratch(&empty);
    }

    #[test]
    fn a_key_file_that_is_not_utf8_is_refused_without_echoing_it() {
        let path = scratch_file("binary", b"\xff\xfeAGE-SECRET-KEY-NOT-REAL\n");
        let error = read_key_line(&path)
            .expect_err("non-UTF-8 key file")
            .to_string();
        assert!(
            !error.contains("AGE-SECRET-KEY"),
            "error echoes key material: {error}"
        );
        remove_scratch(&path);
    }

    /// A pipe or device reports length 0, so the size check passes and only a
    /// bounded read stops it. Unbounded, `/dev/zero` would grow memory forever.
    ///
    /// The pipe comes from `pipe()` rather than `mkfifo`: a writer opening a
    /// named FIFO waits in `open()` until a reader arrives, so a `read_key_line`
    /// that refused without opening the path left the join below waiting
    /// forever instead of failing the test.
    #[cfg(target_os = "linux")]
    #[test]
    fn key_reads_are_bounded_when_the_size_is_unknown() {
        use std::os::fd::AsRawFd;

        let (reader, mut writer) = std::io::pipe().expect("pipe");
        let path = PathBuf::from(format!("/dev/fd/{}", reader.as_raw_fd()));
        // A pipe can hold less than the 20 KiB written (8 KiB once a user is
        // over pipe-user-pages-soft), so the write runs on its own thread.
        let feeder = std::thread::spawn(move || {
            let _ = writer.write_all(&vec![b'A'; MAX_KEY_FILE_BYTES + 4096]);
        });
        let result = read_key_line(&path);
        // With no read end left, a write still waiting on a full pipe fails with
        // EPIPE, so the join returns even when read_key_line read nothing.
        drop(reader);
        feeder.join().expect("writer thread");

        match result {
            Ok(line) => panic!(
                "an over-limit stream was accepted as a {}-byte key",
                line.len()
            ),
            Err(error) => assert!(error.to_string().contains("exceeds"), "unexpected: {error}"),
        }
    }

    /// `--identity <(pass show key)` hands the CLI a `/dev/fd/N` pipe, which
    /// reports no size. The bounded read must still accept a key sent that way.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_key_through_a_pipe_still_reads() {
        use std::os::fd::AsRawFd;

        let (identity, _) = generate_identity_pair();
        let content = format!("# comment\n{identity}\n");
        // Nothing reads the pipe until the write returns, so the content must
        // fit in the smallest pipe Linux creates: one page, at least 4 KiB.
        assert!(content.len() < 4096, "fixture too large for a pipe");
        let (reader, mut writer) = std::io::pipe().expect("pipe");
        writer.write_all(content.as_bytes()).expect("write to pipe");
        drop(writer);

        let path = PathBuf::from(format!("/dev/fd/{}", reader.as_raw_fd()));
        let key = read_key_line(&path).expect("read key from a pipe");
        assert!(key == identity, "the key read from the pipe differs");
        drop(reader);
    }
}
