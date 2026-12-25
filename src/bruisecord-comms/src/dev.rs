//! Pages for trying and measuring the service by hand. Only served with `COMMS_DEV_PAGE=true`.

use axum::Router;
use axum::http::StatusCode;
use axum::http::header::CONTENT_TYPE;
use axum::response::Html;
use axum::routing::get;

const JAVASCRIPT: [(axum::http::HeaderName, &str); 1] = [(CONTENT_TYPE, "text/javascript")];
/// The benchmark compares against the same LiveKit client the web app ships.
const LIVEKIT_CLIENT: &str =
    "../bruisecord-web/node_modules/livekit-client/dist/livekit-client.umd.js";

pub fn routes<S: Clone + Send + Sync + 'static>() -> Router<S> {
    Router::new()
        .route(
            "/dev",
            get(|| async { Html(include_str!("dev/index.html")) }),
        )
        .route(
            "/dev/bench",
            get(|| async { Html(include_str!("dev/bench.html")) }),
        )
        .route(
            "/dev/client.js",
            get(|| async { (JAVASCRIPT, include_str!("dev/client.js")) }),
        )
        .route("/dev/livekit-client.js", get(livekit_client))
}

async fn livekit_client()
-> Result<([(axum::http::HeaderName, &'static str); 1], Vec<u8>), StatusCode> {
    match std::fs::read(LIVEKIT_CLIENT) {
        Ok(script) => Ok((JAVASCRIPT, script)),
        Err(e) => {
            tracing::warn!(
                "can't read {LIVEKIT_CLIENT}: {e}. Run from src/bruisecord-comms, after installing the web client's packages"
            );
            Err(StatusCode::NOT_FOUND)
        }
    }
}
