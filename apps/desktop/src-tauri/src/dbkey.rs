//! The key that encrypts the offline database (SQLCipher).
//!
//! 32 random bytes, made on first run and kept in the OS credential store (Windows
//! Credential Manager, macOS Keychain, Secret Service on Linux) under service
//! `com.dukaandesk.desktop`, account `database-key` — a separate entry from the session
//! token. When no credential store works (a Linux desktop without a Secret Service daemon),
//! the key goes to a `0600` file in its own `keys` folder (mode `0700`), kept apart from
//! the database file. That fallback protects less: anyone who can read the user's files
//! can read the key too. It still means a copy of the database file alone is useless.
//!
//! The key never goes into an error message, a log, the webview or the database. It lives
//! in memory only in [`DbKey`], which wipes itself when dropped.

use crate::error::{Error, Result};
use std::path::{Path, PathBuf};
use std::time::Duration;
use zeroize::{Zeroize, Zeroizing};

const SERVICE: &str = "com.dukaandesk.desktop";
const ACCOUNT: &str = "database-key";
const FILE_NAME: &str = "database.key";
pub const KEY_LEN: usize = 32;

/// A 256-bit database key. Wiped from memory on drop; never printed.
#[derive(Clone, PartialEq, Eq)]
pub struct DbKey(Zeroizing<[u8; KEY_LEN]>);

impl std::fmt::Debug for DbKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("DbKey(..)")
    }
}

impl DbKey {
    /// A new random key from the OS random number generator.
    pub fn generate() -> Result<Self> {
        let mut bytes = Zeroizing::new([0u8; KEY_LEN]);
        getrandom::fill(bytes.as_mut())
            .map_err(|e| Error::Token(format!("could not make a database key: {e}")))?;
        Ok(DbKey(bytes))
    }

    #[cfg(test)]
    pub fn from_bytes(bytes: [u8; KEY_LEN]) -> Self {
        DbKey(Zeroizing::new(bytes))
    }

    /// Lower-case hex, 64 characters.
    pub fn to_hex(&self) -> Zeroizing<String> {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut s = Zeroizing::new(String::with_capacity(KEY_LEN * 2));
        for b in self.0.iter() {
            s.push(HEX[(b >> 4) as usize] as char);
            s.push(HEX[(b & 0xf) as usize] as char);
        }
        s
    }

    /// Parses exactly 64 hex digits (surrounding whitespace allowed).
    pub fn from_hex(s: &str) -> Option<Self> {
        let s = s.trim().as_bytes();
        if s.len() != KEY_LEN * 2 {
            return None;
        }
        fn nibble(c: u8) -> Option<u8> {
            match c {
                b'0'..=b'9' => Some(c - b'0'),
                b'a'..=b'f' => Some(c - b'a' + 10),
                b'A'..=b'F' => Some(c - b'A' + 10),
                _ => None,
            }
        }
        let mut bytes = Zeroizing::new([0u8; KEY_LEN]);
        for (i, pair) in s.chunks_exact(2).enumerate() {
            bytes[i] = (nibble(pair[0])? << 4) | nibble(pair[1])?;
        }
        Some(DbKey(bytes))
    }

    /// The SQLCipher raw-key literal `x'<hex>'` (the key is used as is, no passphrase KDF).
    pub fn sql_literal(&self) -> Zeroizing<String> {
        let hex = self.to_hex();
        let mut s = Zeroizing::new(String::with_capacity(KEY_LEN * 2 + 3));
        s.push_str("x'");
        s.push_str(&hex);
        s.push('\'');
        s
    }
}

/// Keys found for the database, best first (credential store, then the file), and whether
/// the credential store failed to answer (as opposed to having no entry).
#[derive(Debug, Default)]
pub struct Candidates {
    pub keys: Vec<DbKey>,
    pub keychain_failed: bool,
}

/// Where a key was saved.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyLocation {
    Keychain,
    File,
}

pub struct KeyStore {
    use_keyring: bool,
    dir: PathBuf,
}

impl KeyStore {
    /// Credential store first, `dir/database.key` as the fallback. `dir` should not be the
    /// folder that holds the database.
    pub fn new(dir: PathBuf) -> Self {
        KeyStore {
            use_keyring: true,
            dir,
        }
    }

    /// File storage only (tests).
    pub fn file_only(dir: PathBuf) -> Self {
        KeyStore {
            use_keyring: false,
            dir,
        }
    }

    pub fn file(&self) -> PathBuf {
        self.dir.join(FILE_NAME)
    }

    fn entry() -> Option<keyring::Entry> {
        keyring::Entry::new(SERVICE, ACCOUNT).ok()
    }

    /// Every key we can find. A credential store that errors (locked, D-Bus hiccup at
    /// login) is asked again a couple of times before we give up on it, because treating
    /// a temporary failure as "no key" would set the database aside.
    pub fn candidates(&self) -> Result<Candidates> {
        let mut out = Candidates::default();
        if self.use_keyring {
            if let Some(e) = Self::entry() {
                let mut tries = 0;
                loop {
                    match e.get_password() {
                        Ok(hex) => {
                            let hex = Zeroizing::new(hex);
                            if let Some(k) = DbKey::from_hex(&hex) {
                                out.keys.push(k);
                            }
                            break;
                        }
                        Err(keyring::Error::NoEntry) => break,
                        Err(_) if tries < 2 => {
                            tries += 1;
                            std::thread::sleep(Duration::from_millis(400));
                        }
                        Err(_) => {
                            out.keychain_failed = true;
                            break;
                        }
                    }
                }
            }
        }
        if let Some(k) = self.read_file()? {
            if !out.keys.contains(&k) {
                out.keys.push(k);
            }
        }
        Ok(out)
    }

    /// Save `key` as the database key: in the credential store if it works (read back to
    /// be sure, since losing the key loses unsynced changes), else in the `0600` file.
    /// Once the credential store holds it, any file copy is removed.
    pub fn save(&self, key: &DbKey) -> Result<KeyLocation> {
        if self.use_keyring {
            if let Some(e) = Self::entry() {
                let hex = key.to_hex();
                let stored = e.set_password(&hex).is_ok()
                    && e.get_password()
                        .map(|back| {
                            let back = Zeroizing::new(back);
                            DbKey::from_hex(&back).as_ref() == Some(key)
                        })
                        .unwrap_or(false);
                if stored {
                    remove_if_exists(&self.file())?;
                    return Ok(KeyLocation::Keychain);
                }
            }
        }
        self.write_file(key)?;
        Ok(KeyLocation::File)
    }

    /// Forget the key everywhere (sign-out). Without it the old database can't be read.
    pub fn delete(&self) -> Result<()> {
        if self.use_keyring {
            if let Some(e) = Self::entry() {
                match e.delete_credential() {
                    Ok(()) | Err(keyring::Error::NoEntry) => {}
                    // No usable credential store: the key can only be in the file.
                    Err(_) => {}
                }
            }
        }
        if self.file().exists() {
            // Overwrite before unlinking so the key bytes don't linger in free space
            // (best effort: SSDs and copy-on-write file systems may keep old blocks).
            let _ = crate::store::overwrite_file(&self.file());
        }
        remove_if_exists(&self.file())
    }

    fn read_file(&self) -> Result<Option<DbKey>> {
        match std::fs::read_to_string(self.file()) {
            Ok(t) => {
                let t = Zeroizing::new(t);
                Ok(DbKey::from_hex(&t))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(Error::Token(format!(
                "could not read the database key: {e}"
            ))),
        }
    }

    fn write_file(&self, key: &DbKey) -> Result<()> {
        create_private_dir(&self.dir)?;
        let path = self.file();
        let tmp = self.dir.join(format!("{FILE_NAME}.tmp"));
        {
            use std::io::Write;
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create(true).truncate(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut f = opts.open(&tmp)?;
            // An older tmp file from a crash may have had other permissions.
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
            }
            let mut hex = key.to_hex();
            f.write_all(hex.as_bytes())?;
            hex.zeroize();
            f.sync_all()?;
        }
        std::fs::rename(&tmp, &path)?;
        sync_dir(&self.dir);
        Ok(())
    }
}

fn remove_if_exists(p: &Path) -> Result<()> {
    match std::fs::remove_file(p) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(Error::Io(e)),
    }
}

/// Create `dir` (and parents) and, on Unix, make it `0700`.
fn create_private_dir(dir: &Path) -> Result<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// fsync a directory so a rename in it survives a power cut (no-op where unsupported).
pub(crate) fn sync_dir(dir: &Path) {
    #[cfg(unix)]
    {
        if let Ok(d) = std::fs::File::open(dir) {
            let _ = d.sync_all();
        }
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_round_trip_and_debug_hides_key() {
        let k = DbKey::generate().unwrap();
        assert_eq!(DbKey::from_hex(&k.to_hex()), Some(k.clone()));
        assert_eq!(k.to_hex().len(), 64);
        assert!(k.sql_literal().starts_with("x'") && k.sql_literal().ends_with('\''));
        assert_eq!(format!("{k:?}"), "DbKey(..)");
        assert_ne!(DbKey::generate().unwrap(), k, "keys are random");
        assert!(DbKey::from_hex("abc").is_none());
        assert!(DbKey::from_hex(&"g".repeat(64)).is_none());
        assert!(DbKey::from_hex(&"é".repeat(32)).is_none());
    }

    #[test]
    fn file_fallback_is_private_and_deletable() {
        let dir = tempfile::tempdir().unwrap();
        let ks = KeyStore::file_only(dir.path().join("keys"));
        assert!(ks.candidates().unwrap().keys.is_empty());
        let k = DbKey::generate().unwrap();
        assert_eq!(ks.save(&k).unwrap(), KeyLocation::File);
        assert_eq!(ks.candidates().unwrap().keys, vec![k.clone()]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&ks.file()), 0o600);
            assert_eq!(mode(&dir.path().join("keys")), 0o700);
        }
        ks.delete().unwrap();
        assert!(!ks.file().exists());
        assert!(ks.candidates().unwrap().keys.is_empty());
        ks.delete().unwrap(); // twice is fine
    }
}
