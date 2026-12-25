//! Configuration, read once from `COMMS_*` environment variables.

use std::fmt;
use std::net::SocketAddr;

/// A UDP socket to bind, and the address browsers are told to send media to.
///
/// They differ behind NAT or Docker port mapping, where the public address can't be bound.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MediaAddr {
    pub bind: SocketAddr,
    /// `None` means "whatever `bind` resolved to", which also supports port 0 in tests.
    pub advertise: Option<SocketAddr>,
}

#[derive(Clone)]
pub struct Config {
    pub http_addr: SocketAddr,
    pub media_addrs: Vec<MediaAddr>,
    pub api_key: String,
    pub api_secret: String,
    pub max_participants: usize,
    pub dev_page: bool,
}

// Hand-written so the secret can never end up in a log line.
impl fmt::Debug for Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Config")
            .field("http_addr", &self.http_addr)
            .field("media_addrs", &self.media_addrs)
            .field("api_key", &self.api_key)
            .field("api_secret", &"<redacted>")
            .field("max_participants", &self.max_participants)
            .field("dev_page", &self.dev_page)
            .finish()
    }
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let get = |key: &str| lookup(key).filter(|v| !v.trim().is_empty());
        let required = |key: &str| get(key).ok_or_else(|| format!("{key} must be set"));

        let http_addr = get("COMMS_HTTP_ADDR").unwrap_or_else(|| "127.0.0.1:7890".into());
        let media = get("COMMS_MEDIA_ADDRS").unwrap_or_else(|| "127.0.0.1:7891".into());
        let max = get("COMMS_MAX_PARTICIPANTS").unwrap_or_else(|| "20".into());

        Ok(Self {
            http_addr: parse("COMMS_HTTP_ADDR", &http_addr)?,
            media_addrs: media
                .split(',')
                .map(|entry| parse_media_addr(entry.trim()))
                .collect::<Result<_, _>>()?,
            api_key: required("COMMS_API_KEY")?,
            api_secret: required("COMMS_API_SECRET")?,
            max_participants: match parse("COMMS_MAX_PARTICIPANTS", &max)? {
                n @ 2..=50 => n,
                n => return Err(format!("COMMS_MAX_PARTICIPANTS must be 2-50, got {n}")),
            },
            dev_page: match get("COMMS_DEV_PAGE").as_deref() {
                None | Some("false" | "0") => false,
                Some("true" | "1") => true,
                Some(other) => {
                    return Err(format!(
                        "COMMS_DEV_PAGE must be true or false, got {other:?}"
                    ));
                }
            },
        })
    }
}

fn parse<T: std::str::FromStr>(key: &str, value: &str) -> Result<T, String> {
    value
        .parse()
        .map_err(|_| format!("{key} has an invalid value: {value:?}"))
}

/// Parses `ip:port` or `bind-ip:port@advertised-ip:port`.
fn parse_media_addr(entry: &str) -> Result<MediaAddr, String> {
    const KEY: &str = "COMMS_MEDIA_ADDRS";
    let (bind, advertise) = match entry.split_once('@') {
        Some((bind, advertise)) => (parse(KEY, bind)?, Some(parse(KEY, advertise)?)),
        None => (parse(KEY, entry)?, None),
    };
    let bind: SocketAddr = bind;
    let advertise: Option<SocketAddr> = advertise;
    if advertise.unwrap_or(bind).ip().is_unspecified() {
        return Err(format!(
            "{KEY}: {entry:?} would tell browsers to connect to {}. Use a concrete IP, or <bind>@<advertised>",
            advertise.unwrap_or(bind)
        ));
    }
    Ok(MediaAddr { bind, advertise })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn load(vars: &[(&str, &str)]) -> Result<Config, String> {
        let mut all = vec![("COMMS_API_KEY", "key"), ("COMMS_API_SECRET", "s3cret")];
        all.extend_from_slice(vars);
        Config::from_lookup(|key| {
            all.iter()
                .rev()
                .find(|(k, _)| *k == key)
                .map(|(_, v)| v.to_string())
        })
    }

    #[test]
    fn defaults_are_loopback_only_with_dev_page_off() {
        let config = load(&[]).unwrap();
        assert!(config.http_addr.ip().is_loopback());
        assert!(config.media_addrs[0].bind.ip().is_loopback());
        assert!(!config.dev_page);
    }

    #[test]
    fn missing_or_blank_credentials_are_rejected() {
        assert!(
            Config::from_lookup(|_| None)
                .unwrap_err()
                .contains("COMMS_API_KEY")
        );
        assert!(
            load(&[("COMMS_API_SECRET", " ")])
                .unwrap_err()
                .contains("COMMS_API_SECRET")
        );
    }

    #[test]
    fn media_addrs_accept_several_entries_and_nat_mapping() {
        let config = load(&[(
            "COMMS_MEDIA_ADDRS",
            "127.0.0.1:7891, 0.0.0.0:7891@203.0.113.5:9000",
        )])
        .unwrap();
        assert_eq!(config.media_addrs[0].advertise, None);
        assert_eq!(
            config.media_addrs[1].advertise,
            Some("203.0.113.5:9000".parse().unwrap())
        );
    }

    #[test]
    fn unspecified_advertised_address_is_rejected() {
        assert!(load(&[("COMMS_MEDIA_ADDRS", "0.0.0.0:7891")]).is_err());
    }

    #[test]
    fn debug_output_hides_the_secret() {
        assert!(!format!("{:?}", load(&[]).unwrap()).contains("s3cret"));
    }
}
