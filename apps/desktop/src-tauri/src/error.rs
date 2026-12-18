//! One error type for the whole desktop core.
//!
//! Errors cross the IPC boundary as plain strings (the web app shows them to people), so
//! they must never contain the session token or raw server bodies of unbounded size.

use serde::{Serialize, Serializer};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// The caller sent something we refuse to store or send (bad entity, bad URL, too big...).
    #[error("{0}")]
    Invalid(String),
    #[error("local database error: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("could not read or write JSON: {0}")]
    Json(#[from] serde_json::Error),
    #[error("network error: {0}")]
    Network(String),
    #[error("{0}")]
    Server(String),
    #[error("secure storage error: {0}")]
    Token(String),
    #[error("file error: {0}")]
    Io(#[from] std::io::Error),
    #[error("desktop error: {0}")]
    Tauri(String),
}

impl Error {
    pub fn invalid(msg: impl Into<String>) -> Self {
        Error::Invalid(msg.into())
    }
}

impl From<tauri::Error> for Error {
    fn from(e: tauri::Error) -> Self {
        Error::Tauri(e.to_string())
    }
}

impl From<reqwest::Error> for Error {
    fn from(e: reqwest::Error) -> Self {
        // reqwest's Display includes the URL but never request headers, so the bearer token
        // cannot leak through here. Strip the query string anyway to keep messages short.
        Error::Network(e.without_url().to_string())
    }
}

impl Serialize for Error {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

pub type Result<T> = std::result::Result<T, Error>;
