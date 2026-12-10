//! Connection specifications and the engine-neutral read interface.
mod sqlite;

use crate::query::{ReadQuery, Value};
use percent_encoding::percent_decode_str;
use std::{fmt, path::PathBuf, str::FromStr, time::Duration};
use thiserror::Error;
use url::Url;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Engine {
    Sqlite,
    Postgres,
    Mysql,
    Mssql,
}

pub struct ConnectionSpec(Target);
enum Target {
    File(PathBuf),
    Server(Engine, Url),
}

impl ConnectionSpec {
    /// The absolute local file URI returned by a desktop chooser.
    pub fn from_file_uri(uri: &str) -> Result<Self, SourceError> {
        let rest = uri.strip_prefix("file:").ok_or(SourceError::InvalidUrl)?;
        let path = if let Some(authority_path) = rest.strip_prefix("//") {
            let (authority, _) = authority_path
                .split_once('/')
                .ok_or(SourceError::InvalidUrl)?;
            if !authority.is_empty() && !authority.eq_ignore_ascii_case("localhost") {
                return Err(SourceError::InvalidUrl);
            }
            &authority_path[authority.len()..]
        } else {
            rest
        };
        if !path.starts_with('/')
            || path.starts_with("//")
            || path.ends_with('/')
            || path.match_indices('%').any(|(i, _)| {
                !path
                    .as_bytes()
                    .get(i + 1..i + 3)
                    .is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit))
            })
        {
            return Err(SourceError::InvalidUrl);
        }
        Self::sqlite_path(path)
    }

    fn sqlite_path(rest: &str) -> Result<Self, SourceError> {
        if rest.contains(['?', '#']) {
            return Err(SourceError::InvalidUrl);
        }
        let path = percent_decode_str(rest)
            .decode_utf8()
            .map_err(|_| SourceError::InvalidUrl)?;
        if path.contains('\0') || PathBuf::from(path.as_ref()).file_name().is_none() {
            return Err(SourceError::InvalidUrl);
        }
        Ok(Self(Target::File(path.as_ref().into())))
    }

    pub fn engine(&self) -> Engine {
        match self.0 {
            Target::File(_) => Engine::Sqlite,
            Target::Server(engine, _) => engine,
        }
    }
    pub fn database(&self) -> &str {
        match &self.0 {
            Target::File(p) => p.file_name().and_then(|n| n.to_str()).unwrap_or_default(),
            Target::Server(_, url) => url.path().trim_start_matches('/'),
        }
    }
}

impl fmt::Display for ConnectionSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?} connection (redacted)", self.engine())
    }
}
impl fmt::Debug for ConnectionSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}

impl FromStr for ConnectionSpec {
    type Err = SourceError;
    fn from_str(input: &str) -> Result<Self, Self::Err> {
        let (scheme, rest) = input.split_once("://").ok_or(SourceError::InvalidUrl)?;
        let engine = match scheme.to_ascii_lowercase().as_str() {
            "sqlite" => return Self::sqlite_path(rest),
            "mysql" | "mariadb" => Engine::Mysql,
            "postgres" | "postgresql" => Engine::Postgres,
            "mssql" | "sqlserver" => Engine::Mssql,
            _ => return Err(SourceError::InvalidUrl),
        };
        let url = Url::parse(input).map_err(|_| SourceError::InvalidUrl)?;
        if url.host_str().is_none()
            || url.path().trim_start_matches('/').is_empty()
            || url.fragment().is_some()
        {
            return Err(SourceError::InvalidUrl);
        }
        Ok(Self(Target::Server(engine, url)))
    }
}

#[derive(Clone, Copy, Debug, Error, PartialEq, Eq)]
pub enum DatabaseErrorKind {
    #[error("database is locked")]
    Busy,
    #[error("table does not exist")]
    MissingTable,
    #[error("column does not exist")]
    MissingColumn,
    #[error("database file does not exist")]
    MissingFile,
    /// The file or a WAL side file could not be opened or created for reading.
    #[error("database file could not be opened read-only")]
    CannotOpen,
    #[error("other database error")]
    Other,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum SourceError {
    #[error("invalid or unsupported connection URL")]
    InvalidUrl,
    #[error("{0:?} connections are not supported yet")]
    UnsupportedEngine(Engine),
    #[error("could not open database read-only: {0}")]
    Connect(DatabaseErrorKind),
    #[error("query timed out")]
    Timeout,
    #[error("query failed: {0}")]
    Query(DatabaseErrorKind),
    #[error(transparent)]
    Guard(#[from] crate::readonly::Rejected),
}

pub(crate) const POOL_SIZE: u32 = 3;
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(5);
pub type Row = Vec<(String, Value)>;
pub struct Source(sqlite::Session);
impl Source {
    pub async fn connect(spec: &ConnectionSpec) -> Result<Self, SourceError> {
        Self::connect_with_timeout(spec, DEFAULT_TIMEOUT).await
    }
    pub async fn connect_with_timeout(
        spec: &ConnectionSpec,
        timeout: Duration,
    ) -> Result<Self, SourceError> {
        match &spec.0 {
            Target::File(path) => sqlite::Session::open(path, timeout).await.map(Self),
            Target::Server(engine, _) => Err(SourceError::UnsupportedEngine(*engine)),
        }
    }
    /// Read table metadata from a consistent catalog snapshot, including candidate unique keys.
    pub async fn introspect(&self) -> Result<Vec<crate::schema::RawTable>, SourceError> {
        self.0.introspect().await
    }
    pub async fn execute(&self, query: &ReadQuery) -> Result<Vec<Row>, SourceError> {
        self.0.execute(query).await
    }
}
