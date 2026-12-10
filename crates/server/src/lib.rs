//! Rowtrail's local web server: the HTTP API of `docs/API.md`, local security and the embedded UI.
mod api;
mod assets;
mod picker;
mod security;

pub use api::State;
pub use security::Token;

use axum::{Router, middleware};
use std::sync::Arc;

/// Settings fixed when the server starts.
pub struct Config {
    pub port: u16,
    pub token: Token,
    /// Also accept the Vite dev server's origin (`--dev-cors`).
    pub dev_cors: bool,
}

/// The complete application: request checks, API routes and the embedded UI.
pub fn app(config: Config, state: Arc<State>) -> Router {
    api::routes(state)
        .fallback(assets::serve)
        .layer(middleware::from_fn_with_state(
            Arc::new(config),
            security::check_request,
        ))
}
