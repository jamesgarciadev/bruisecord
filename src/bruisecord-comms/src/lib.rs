//! Bruisecord comms: a small audio-only SFU. See `docs/rust-comms-design.md`.

pub mod auth;
pub mod config;
mod dev;
pub mod engine;
pub mod media;
pub mod negotiate;
pub mod protocol;
pub mod rebase;
pub mod server;
