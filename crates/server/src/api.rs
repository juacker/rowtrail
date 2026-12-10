//! The JSON endpoints of `docs/API.md` over in-memory connections.
use axum::{
    Json, Router,
    extract::{self, FromRequest, Path, Request},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{any, delete, get, post},
};
use rowtrail_core::{
    explore::{self, Direction, ExploreError, Page},
    infer::infer_schema,
    row::RowRef,
    schema::{RawTable, Schema},
    search::{self, SearchResult},
    source::{ConnectionSpec, DatabaseErrorKind, Source, SourceError},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};
use std::sync::{
    Arc, PoisonError, RwLock,
    atomic::{AtomicU64, Ordering},
};

#[derive(Debug)]
pub struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: String,
}

impl ApiError {
    pub fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
        }
    }
    fn not_found(message: &str) -> Self {
        Self::new(StatusCode::NOT_FOUND, "not_found", message)
    }
    fn bad_request(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "bad_request", message)
    }
    pub fn code(&self) -> &'static str {
        self.code
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = serde_json::json!({"error": {"code": self.code, "message": self.message}});
        (self.status, Json(body)).into_response()
    }
}

const CANNOT_OPEN: &str = "Rowtrail could not open the database file read-only. Check that the \
    file and its folder are readable. A database in WAL mode also needs its -wal and -shm files \
    to exist next to it, or a folder SQLite can create them in.";

/// Errors while opening a connection or reading its schema.
fn connect_error(error: SourceError) -> ApiError {
    match error {
        SourceError::InvalidUrl | SourceError::UnsupportedEngine(_) => ApiError::new(
            StatusCode::BAD_REQUEST,
            "unsupported_url",
            error.to_string(),
        ),
        SourceError::Connect(DatabaseErrorKind::CannotOpen)
        | SourceError::Query(DatabaseErrorKind::CannotOpen) => {
            ApiError::new(StatusCode::BAD_GATEWAY, "cannot_open_readonly", CANNOT_OPEN)
        }
        _ => ApiError::new(StatusCode::BAD_GATEWAY, "connect_failed", error.to_string()),
    }
}

/// Errors while reading rows from an open connection.
fn read_error(error: SourceError) -> ApiError {
    match error {
        SourceError::Timeout => {
            ApiError::new(StatusCode::GATEWAY_TIMEOUT, "timeout", "query timed out")
        }
        SourceError::Connect(DatabaseErrorKind::CannotOpen)
        | SourceError::Query(DatabaseErrorKind::CannotOpen) => {
            ApiError::new(StatusCode::BAD_GATEWAY, "cannot_open_readonly", CANNOT_OPEN)
        }
        SourceError::Guard(_) => ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            "the read-only guard rejected a generated query",
        ),
        _ => ApiError::new(StatusCode::BAD_GATEWAY, "query_failed", error.to_string()),
    }
}

fn explore_error(error: ExploreError) -> ApiError {
    match error {
        ExploreError::UnknownEntity => ApiError::not_found("unknown entity"),
        ExploreError::UnknownRelation => {
            ApiError::not_found("unknown relation for this entity and direction")
        }
        ExploreError::NavigationUnavailable => ApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "navigation_unavailable",
            error.to_string(),
        ),
        ExploreError::InvalidKey => {
            ApiError::new(StatusCode::BAD_REQUEST, "invalid_key", error.to_string())
        }
        ExploreError::InvalidLimit => ApiError::bad_request(error.to_string()),
        ExploreError::Source(error) => read_error(error),
    }
}

/// A JSON request body whose rejection uses the API error shape.
struct Body<T>(T);

impl<T: DeserializeOwned, S: Send + Sync> FromRequest<S> for Body<T> {
    type Rejection = ApiError;
    async fn from_request(request: Request, state: &S) -> Result<Self, ApiError> {
        Json::<T>::from_request(request, state)
            .await
            .map(|Json(body)| Self(body))
            .map_err(|rejection| ApiError::bad_request(rejection.body_text()))
    }
}

struct Connection {
    id: String,
    name: String,
    database: String,
    source: Source,
    schema: RwLock<Arc<Schema>>,
    refreshing: tokio::sync::Mutex<()>,
}

impl Connection {
    fn schema(&self) -> Arc<Schema> {
        self.schema
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }
    /// Read the schema again and publish it. One refresh runs at a time, so an older read never
    /// replaces the schema a newer one published.
    async fn refresh(
        &self,
        introspect: impl AsyncFnOnce(&Source) -> Result<Vec<RawTable>, SourceError>,
    ) -> Result<(), SourceError> {
        let _running = self.refreshing.lock().await;
        let tables = introspect(&self.source).await?;
        *self.schema.write().unwrap_or_else(PoisonError::into_inner) =
            Arc::new(infer_schema(&self.id, &tables));
        Ok(())
    }

    fn info(&self) -> ConnectionInfo {
        ConnectionInfo {
            id: self.id.clone(),
            name: self.name.clone(),
            engine: "sqlite",
            database: self.database.clone(),
            readonly: ReadonlyInfo {
                session_enforced: true,
                user_can_write: None,
                notes: vec!["Opened with mode=ro and PRAGMA query_only = ON.".into()],
            },
            entity_count: self.schema().entities.len(),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct ConnectionInfo {
    pub id: String,
    pub name: String,
    pub engine: &'static str,
    pub database: String,
    pub readonly: ReadonlyInfo,
    pub entity_count: usize,
}

#[derive(Debug, Serialize)]
pub struct ReadonlyInfo {
    pub session_enforced: bool,
    pub user_can_write: Option<bool>,
    pub notes: Vec<String>,
}

/// The server's connections. They live in memory only.
#[derive(Default)]
pub struct State {
    connections: RwLock<Vec<Arc<Connection>>>,
    next_id: AtomicU64,
    picker: crate::picker::Picker,
}

impl State {
    fn connections(&self) -> Vec<Arc<Connection>> {
        self.connections
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn connection(&self, id: &str) -> Result<Arc<Connection>, ApiError> {
        self.connections()
            .into_iter()
            .find(|c| c.id == id)
            .ok_or_else(|| ApiError::not_found("unknown connection"))
    }

    /// The connection whose schema holds `entity`, with that schema.
    fn owner(&self, entity: &str) -> Result<(Arc<Connection>, Arc<Schema>), ApiError> {
        self.connections()
            .into_iter()
            .map(|c| {
                let schema = c.schema();
                (c, schema)
            })
            .find(|(_, schema)| schema.entities.iter().any(|e| e.id == entity))
            .ok_or_else(|| ApiError::not_found("unknown entity"))
    }

    /// Open `url` read-only, read its schema and keep it as a new connection.
    pub async fn add(&self, url: &str, name: Option<String>) -> Result<ConnectionInfo, ApiError> {
        self.add_spec(url.parse().map_err(connect_error)?, name)
            .await
    }

    pub fn stop_picker(&self) {
        self.picker.stop();
    }

    async fn add_spec(
        &self,
        spec: ConnectionSpec,
        name: Option<String>,
    ) -> Result<ConnectionInfo, ApiError> {
        let source = Source::connect(&spec).await.map_err(connect_error)?;
        let tables = source.introspect().await.map_err(connect_error)?;
        let id = format!("c{}", self.next_id.fetch_add(1, Ordering::Relaxed) + 1);
        let database = spec.database().to_owned();
        let connection = Arc::new(Connection {
            schema: RwLock::new(Arc::new(infer_schema(&id, &tables))),
            name: name
                .filter(|n| !n.trim().is_empty())
                .unwrap_or_else(|| database.clone()),
            id,
            database,
            source,
            refreshing: Default::default(),
        });
        let info = connection.info();
        self.connections
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .push(connection);
        Ok(info)
    }
}

type Shared = extract::State<Arc<State>>;

pub fn routes(state: Arc<State>) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/connections", get(list).post(add))
        .route("/api/connections/pick-sqlite", post(pick_sqlite))
        .route("/api/connections/{id}", delete(remove))
        .route("/api/connections/{id}/refresh", post(refresh))
        .route("/api/schema", get(schema))
        .route("/api/search", post(search_values))
        .route("/api/row", post(row))
        .route("/api/neighbors", post(neighbors))
        .route("/api/related", post(related))
        .route("/api", any(no_route))
        .route("/api/{*rest}", any(no_route))
        .method_not_allowed_fallback(method_not_allowed)
        .with_state(state)
}

async fn no_route() -> ApiError {
    ApiError::not_found("no such API route")
}

async fn method_not_allowed() -> ApiError {
    ApiError::new(
        StatusCode::METHOD_NOT_ALLOWED,
        "method_not_allowed",
        "method not allowed for this route",
    )
}

async fn health() -> Json<Value> {
    Json(serde_json::json!({"ok": true, "version": env!("CARGO_PKG_VERSION")}))
}

async fn list(extract::State(state): Shared) -> Json<Vec<ConnectionInfo>> {
    Json(state.connections().iter().map(|c| c.info()).collect())
}

#[derive(Deserialize)]
struct AddRequest {
    name: Option<String>,
    url: String,
}

async fn add(
    extract::State(state): Shared,
    Body(body): Body<AddRequest>,
) -> Result<(StatusCode, Json<ConnectionInfo>), ApiError> {
    let info = state.add(&body.url, body.name).await?;
    Ok((StatusCode::CREATED, Json(info)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PickRequest {
    name: Option<String>,
}

async fn pick_sqlite(
    extract::State(state): Shared,
    body: Result<Json<PickRequest>, extract::rejection::JsonRejection>,
) -> Result<Response, ApiError> {
    let Json(body) = body.map_err(|_| {
        ApiError::bad_request("Expected an object with an optional connection name.")
    })?;
    match state.picker.pick().await? {
        Some(spec) => Ok((
            StatusCode::CREATED,
            Json(state.add_spec(spec, body.name).await?),
        )
            .into_response()),
        None => Ok(StatusCode::NO_CONTENT.into_response()),
    }
}

async fn remove(
    extract::State(state): Shared,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let mut connections = state
        .connections
        .write()
        .unwrap_or_else(PoisonError::into_inner);
    let index = connections
        .iter()
        .position(|c| c.id == id)
        .ok_or_else(|| ApiError::not_found("unknown connection"))?;
    connections.remove(index);
    Ok(StatusCode::NO_CONTENT)
}

async fn refresh(
    extract::State(state): Shared,
    Path(id): Path<String>,
) -> Result<Json<ConnectionInfo>, ApiError> {
    let connection = state.connection(&id)?;
    connection
        .refresh(Source::introspect)
        .await
        .map_err(read_error)?;
    Ok(Json(connection.info()))
}

async fn schema(extract::State(state): Shared) -> Json<Schema> {
    let mut combined = Schema::default();
    for connection in state.connections() {
        let schema = connection.schema();
        combined.entities.extend(schema.entities.iter().cloned());
        combined.relations.extend(schema.relations.iter().cloned());
    }
    Json(combined)
}

#[derive(Deserialize)]
struct SearchRequest {
    q: String,
    limit: Option<u64>,
    connections: Option<Vec<String>>,
}

async fn search_values(
    extract::State(state): Shared,
    Body(body): Body<SearchRequest>,
) -> Result<Json<SearchResult>, ApiError> {
    let selected: Vec<_> = state
        .connections()
        .into_iter()
        .filter(|c| {
            body.connections
                .as_ref()
                .is_none_or(|ids| ids.contains(&c.id))
        })
        .map(|c| {
            let schema = c.schema();
            (c, schema)
        })
        .collect();
    let sources: Vec<_> = selected
        .iter()
        .map(|(c, s)| (&c.source, s.as_ref()))
        .collect();
    // Limits above the documented maximum clamp to it.
    let limit = body.limit.map(|l| l.min(500) as u32);
    search::search(&sources, &body.q, limit)
        .await
        .map(Json)
        .map_err(|e| ApiError::bad_request(e.to_string()))
}

#[derive(Deserialize)]
struct RowRequest {
    entity: String,
    key: Map<String, Value>,
}

async fn row(
    extract::State(state): Shared,
    Body(body): Body<RowRequest>,
) -> Result<Json<RowRef>, ApiError> {
    let (connection, schema) = state.owner(&body.entity)?;
    explore::row(&connection.source, &schema, &body.entity, &body.key)
        .await
        .map_err(explore_error)?
        .map(Json)
        .ok_or_else(|| ApiError::not_found("row not found"))
}

async fn neighbors(
    extract::State(state): Shared,
    Body(body): Body<RowRequest>,
) -> Result<Json<explore::Neighbors>, ApiError> {
    let (connection, schema) = state.owner(&body.entity)?;
    explore::neighbors(&connection.source, &schema, &body.entity, &body.key)
        .await
        .map_err(explore_error)?
        .map(Json)
        .ok_or_else(|| ApiError::not_found("row not found"))
}

#[derive(Deserialize)]
struct RelatedRequest {
    entity: String,
    key: Map<String, Value>,
    relation: String,
    direction: Direction,
    limit: Option<u64>,
    #[serde(default)]
    offset: u32,
}

async fn related(
    extract::State(state): Shared,
    Body(body): Body<RelatedRequest>,
) -> Result<Json<explore::Related>, ApiError> {
    let (connection, schema) = state.owner(&body.entity)?;
    let page = Page {
        limit: body
            .limit
            .map(|l| l.min(rowtrail_core::query::MAX_ROWS.into()) as u32),
        offset: body.offset,
    };
    explore::related(
        &connection.source,
        &schema,
        &body.entity,
        &body.key,
        &body.relation,
        body.direction,
        page,
    )
    .await
    .map_err(explore_error)?
    .map(Json)
    .ok_or_else(|| ApiError::not_found("row not found"))
}

#[cfg(test)]
mod tests;
