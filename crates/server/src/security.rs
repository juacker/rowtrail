//! Local-server request checks: Host and Origin validation, dev CORS and the bearer token.
use crate::{Config, api::ApiError};
use axum::{
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use std::{fmt, sync::Arc};

/// The session token: 32 random bytes, hex-encoded.
#[derive(Clone)]
pub struct Token(String);

impl Token {
    pub fn random() -> Result<Self, getrandom::Error> {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes)?;
        Ok(Self(bytes.iter().map(|b| format!("{b:02x}")).collect()))
    }
    /// A fixed token (`ROWTRAIL_DEV_TOKEN`); `None` if empty or not a valid header value.
    pub fn fixed(value: String) -> Option<Self> {
        (!value.is_empty() && HeaderValue::from_str(&value).is_ok()).then_some(Self(value))
    }
    pub fn as_str(&self) -> &str {
        &self.0
    }
    fn matches(&self, presented: &[u8]) -> bool {
        let expected = self.0.as_bytes();
        // Compare every byte so the time taken does not reveal the matching prefix.
        expected.len() == presented.len()
            && expected
                .iter()
                .zip(presented)
                .fold(0u8, |diff, (a, b)| diff | (a ^ b))
                == 0
    }
}

impl fmt::Debug for Token {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Token(redacted)")
    }
}

const DEV_ORIGINS: [&str; 2] = ["http://localhost:5173", "http://127.0.0.1:5173"];

fn own_host(port: u16, value: &str) -> bool {
    value == format!("127.0.0.1:{port}") || value == format!("localhost:{port}")
}

fn needs_token(path: &str) -> bool {
    (path == "/api" || path.starts_with("/api/")) && path != "/api/health"
}

fn bearer(headers: &HeaderMap) -> Option<&[u8]> {
    headers
        .get(header::AUTHORIZATION)?
        .as_bytes()
        .strip_prefix(b"Bearer ")
}

/// Applies the checks of `docs/API.md` "Server security" to every request, including static assets.
pub async fn check_request(
    State(config): State<Arc<Config>>,
    request: Request,
    next: Next,
) -> Response {
    let headers = request.headers();
    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok());
    if !host.is_some_and(|host| own_host(config.port, host)) {
        return ApiError::new(StatusCode::FORBIDDEN, "forbidden", "Host not allowed")
            .into_response();
    }
    let mut dev_origin = None;
    if let Some(origin) = headers.get(header::ORIGIN) {
        let allowed = origin.to_str().ok().and_then(|origin| {
            let own = origin
                .strip_prefix("http://")
                .is_some_and(|host| own_host(config.port, host));
            let dev = config.dev_cors && DEV_ORIGINS.contains(&origin);
            (own || dev).then_some(dev)
        });
        match allowed {
            None => {
                return ApiError::new(StatusCode::FORBIDDEN, "forbidden", "Origin not allowed")
                    .into_response();
            }
            Some(true) => dev_origin = Some(origin.clone()),
            Some(false) => {}
        }
    }
    if let Some(origin) = dev_origin.as_ref()
        && request.method() == Method::OPTIONS
    {
        return with_cors(StatusCode::NO_CONTENT.into_response(), origin, true);
    }
    let mut response = if needs_token(request.uri().path())
        && !bearer(request.headers()).is_some_and(|t| config.token.matches(t))
    {
        ApiError::new(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Missing or invalid token. Open the link Rowtrail printed when it started.",
        )
        .into_response()
    } else {
        next.run(request).await
    };
    let headers = response.headers_mut();
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    match dev_origin {
        Some(origin) => with_cors(response, &origin, false),
        None => response,
    }
}

fn with_cors(mut response: Response, origin: &HeaderValue, preflight: bool) -> Response {
    let headers = response.headers_mut();
    headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
    headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    if preflight {
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, POST, DELETE"),
        );
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static("authorization, content-type"),
        );
        headers.insert(
            header::ACCESS_CONTROL_MAX_AGE,
            HeaderValue::from_static("600"),
        );
    }
    response
}
