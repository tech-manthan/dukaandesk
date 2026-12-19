//! Session token storage.
//!
//! First choice is the OS credential store through the `keyring` crate (Windows Credential
//! Manager, macOS Keychain, Secret Service/GNOME Keyring/KWallet on Linux). If no credential
//! store is available (for example a Linux desktop without a Secret Service daemon), the
//! token falls back to a file in the app data dir, readable only by the current user
//! (mode 0600 on Unix; on Windows the per-user AppData ACLs apply). The token is never
//! written to localStorage, the SQLite cache, or any log.

use crate::error::{Error, Result};
use crate::validate::validate_token;
use std::path::PathBuf;

const SERVICE: &str = "com.dukaandesk.desktop";
const ACCOUNT: &str = "session";
const FILE_NAME: &str = "session.token";

pub struct TokenStore {
    use_keyring: bool,
    dir: PathBuf,
}

impl TokenStore {
    pub fn new(app_data_dir: PathBuf) -> Self {
        TokenStore {
            use_keyring: true,
            dir: app_data_dir,
        }
    }

    /// File storage only (tests, or when the keychain is unwanted).
    pub fn file_only(dir: PathBuf) -> Self {
        TokenStore {
            use_keyring: false,
            dir,
        }
    }

    fn file(&self) -> PathBuf {
        self.dir.join(FILE_NAME)
    }

    fn entry() -> Option<keyring::Entry> {
        keyring::Entry::new(SERVICE, ACCOUNT).ok()
    }

    pub fn save(&self, token: Option<&str>) -> Result<()> {
        match token {
            None => self.clear(),
            Some(t) => {
                validate_token(t)?;
                if self.use_keyring {
                    if let Some(e) = Self::entry() {
                        if e.set_password(t).is_ok() {
                            // Make sure an older fallback copy doesn't linger.
                            let _ = std::fs::remove_file(self.file());
                            return Ok(());
                        }
                    }
                }
                self.write_file(t)
            }
        }
    }

    pub fn load(&self) -> Result<Option<String>> {
        if self.use_keyring {
            if let Some(e) = Self::entry() {
                match e.get_password() {
                    Ok(t) => return Ok(Some(t)),
                    Err(keyring::Error::NoEntry) => {}
                    Err(_) => {} // no usable keychain: try the file
                }
            }
        }
        match std::fs::read_to_string(self.file()) {
            Ok(t) => {
                let t = t.trim().to_string();
                Ok(if validate_token(&t).is_ok() {
                    Some(t)
                } else {
                    None
                })
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(Error::Token(e.to_string())),
        }
    }

    pub fn clear(&self) -> Result<()> {
        if self.use_keyring {
            if let Some(e) = Self::entry() {
                let _ = e.delete_credential();
            }
        }
        match std::fs::remove_file(self.file()) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(Error::Token(e.to_string())),
        }
    }

    fn write_file(&self, token: &str) -> Result<()> {
        std::fs::create_dir_all(&self.dir)?;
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
            // `mode` only applies when the file is created: a leftover tmp file from a crash
            // (or one planted with wider permissions) must not keep them.
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
            }
            f.write_all(token.as_bytes())?;
            f.sync_all()?;
        }
        std::fs::rename(&tmp, &path)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_round_trip_and_permissions() {
        let dir = tempfile::tempdir().unwrap();
        let ts = TokenStore::file_only(dir.path().join("data"));
        assert_eq!(ts.load().unwrap(), None);
        ts.save(Some("tok.abc-123")).unwrap();
        assert_eq!(ts.load().unwrap().as_deref(), Some("tok.abc-123"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(ts.file()).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        ts.save(Some("tok2")).unwrap();
        assert_eq!(ts.load().unwrap().as_deref(), Some("tok2"));
        ts.save(None).unwrap();
        assert_eq!(ts.load().unwrap(), None);
        ts.clear().unwrap(); // clearing twice is fine
    }

    #[cfg(unix)]
    #[test]
    fn leftover_tmp_file_does_not_widen_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let ts = TokenStore::file_only(dir.path().to_path_buf());
        let tmp = dir.path().join(format!("{FILE_NAME}.tmp"));
        std::fs::write(&tmp, "old").unwrap();
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644)).unwrap();
        ts.save(Some("tok-xyz")).unwrap();
        let mode = std::fs::metadata(ts.file()).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(ts.load().unwrap().as_deref(), Some("tok-xyz"));
    }

    #[test]
    fn rejects_bad_tokens() {
        let dir = tempfile::tempdir().unwrap();
        let ts = TokenStore::file_only(dir.path().to_path_buf());
        assert!(ts.save(Some("")).is_err());
        assert!(ts.save(Some("a\nb")).is_err());
        assert_eq!(ts.load().unwrap(), None);
    }
}
