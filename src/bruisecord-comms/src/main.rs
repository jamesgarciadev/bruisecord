use std::process::ExitCode;

use bruisecord_comms::auth::{Access, Authenticator};
use bruisecord_comms::config::Config;
use bruisecord_comms::server::Server;
use tracing_subscriber::EnvFilter;

const USAGE: &str = "usage: bruisecord-comms                        run the service
       bruisecord-comms token <room> <user>    print a one-hour voice token, for testing";

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        [] => serve().await,
        ["token", room, user] => print_token(room, user),
        _ => Err(USAGE.into()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

async fn serve() -> Result<(), String> {
    // str0m::format warns once per audio line that we don't use RED, which every browser offers.
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("warn,bruisecord_comms=info,str0m::format=error"));
    tracing_subscriber::fmt().with_env_filter(filter).init();

    let config = Config::from_env()?;
    let server = Server::bind(&config).await.map_err(|e| e.to_string())?;
    let http = server.http_addr().map_err(|e| e.to_string())?;
    tracing::info!(%http, media = ?server.media_addrs(), "listening");
    if config.dev_page {
        tracing::warn!("test page enabled at http://{http}/dev");
    }

    tokio::select! {
        result = server.run() => result.map_err(|e| e.to_string()),
        _ = tokio::signal::ctrl_c() => Ok(()),
    }
}

fn print_token(room: &str, user: &str) -> Result<(), String> {
    let config = Config::from_env()?;
    let access = Access {
        user_id: user.into(),
        room: room.into(),
        can_publish: true,
        can_subscribe: true,
    };
    println!(
        "{}",
        Authenticator::new(&config.api_key, &config.api_secret).mint(&access)
    );
    Ok(())
}
