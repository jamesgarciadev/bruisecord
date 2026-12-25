//! Voice token verification.
//!
//! Accepts exactly what `POST /api/voice/{channelId}/token` mints today (bible §6.3): an HS256 JWT
//! with LiveKit-style grants. The API stays the only place that decides who may join a channel.

use std::time::{SystemTime, UNIX_EPOCH};

use jsonwebtoken::{Algorithm, DecodingKey, EncodingKey, Header, Validation, decode, encode};
use serde::{Deserialize, Serialize};

/// Clock skew allowance, same as the API's own JWT validation.
const LEEWAY_SECS: u64 = 30;
const MAX_ID_LEN: usize = 128;

#[derive(Debug, Serialize, Deserialize)]
struct Claims {
    iss: String,
    sub: String,
    nbf: u64,
    exp: u64,
    video: Grants,
}

// A grant missing from the token is treated as denied.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Grants {
    room_join: bool,
    room: String,
    can_publish: bool,
    can_subscribe: bool,
}

/// What a verified token allows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Access {
    pub user_id: String,
    pub room: String,
    pub can_publish: bool,
    pub can_subscribe: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum AuthError {
    /// Bad signature, expired, wrong issuer, or malformed.
    Invalid,
    /// Genuine token, but it doesn't grant joining a room.
    Forbidden,
}

pub struct Authenticator {
    issuer: String,
    encoding: EncodingKey,
    decoding: DecodingKey,
    validation: Validation,
}

impl Authenticator {
    pub fn new(api_key: &str, api_secret: &str) -> Self {
        // Pinning HS256 means the token can't pick its own algorithm.
        let mut validation = Validation::new(Algorithm::HS256);
        validation.leeway = LEEWAY_SECS;
        validation.validate_nbf = true;
        validation.set_issuer(&[api_key]);
        validation.set_required_spec_claims(&["exp", "nbf", "iss", "sub"]);
        Self {
            issuer: api_key.to_owned(),
            encoding: EncodingKey::from_secret(api_secret.as_bytes())
                .expect("config rejects empty secrets"),
            decoding: DecodingKey::from_secret(api_secret.as_bytes())
                .expect("config rejects empty secrets"),
            validation,
        }
    }

    pub fn verify(&self, token: &str) -> Result<Access, AuthError> {
        let claims = decode::<Claims>(token, &self.decoding, &self.validation)
            .map_err(|e| {
                tracing::debug!("token rejected: {e}");
                AuthError::Invalid
            })?
            .claims;
        let valid_id = |id: &str| !id.is_empty() && id.len() <= MAX_ID_LEN;
        if !claims.video.room_join || !valid_id(&claims.video.room) || !valid_id(&claims.sub) {
            return Err(AuthError::Forbidden);
        }
        Ok(Access {
            user_id: claims.sub,
            room: claims.video.room,
            can_publish: claims.video.can_publish,
            can_subscribe: claims.video.can_subscribe,
        })
    }

    /// Mints a one-hour token like the API's. For the `token` CLI command and tests only.
    pub fn mint(&self, access: &Access) -> String {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock is after 1970")
            .as_secs();
        let claims = Claims {
            iss: self.issuer.clone(),
            sub: access.user_id.clone(),
            nbf: now,
            exp: now + 3600,
            video: Grants {
                room_join: true,
                room: access.room.clone(),
                can_publish: access.can_publish,
                can_subscribe: access.can_subscribe,
            },
        };
        encode(&Header::new(Algorithm::HS256), &claims, &self.encoding)
            .expect("HS256 signing works")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // Short on purpose: LiveKit's dev secret is six bytes, and it has to work here too.
    const SECRET: &str = "secret";

    fn sign(header: Header, claims: serde_json::Value, secret: &str) -> String {
        encode(
            &header,
            &claims,
            &EncodingKey::from_secret(secret.as_bytes()).unwrap(),
        )
        .unwrap()
    }

    fn now() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64
    }

    /// The exact payload shape `LiveKitTokenProvider.Mint` produces.
    fn api_claims(from: i64, until: i64) -> serde_json::Value {
        json!({
            "iss": "devkey", "sub": "user-1", "nbf": from, "exp": until, "name": "user-1",
            "video": { "roomJoin": true, "room": "channel-1", "canPublish": true,
                       "canSubscribe": true, "canPublishData": true }
        })
    }

    fn verify(token: &str) -> Result<Access, AuthError> {
        Authenticator::new("devkey", SECRET).verify(token)
    }

    #[test]
    fn accepts_the_token_shape_the_api_mints_today() {
        // The API's header is only {"alg":"HS256"}, with no "typ".
        let mut header = Header::new(Algorithm::HS256);
        header.typ = None;
        let access = verify(&sign(header, api_claims(now(), now() + 3600), SECRET)).unwrap();
        assert_eq!(
            (access.user_id.as_str(), access.room.as_str()),
            ("user-1", "channel-1")
        );
        assert!(access.can_publish && access.can_subscribe);
    }

    #[test]
    fn rejects_forged_expired_and_not_yet_valid_tokens() {
        let hs256 = || Header::new(Algorithm::HS256);
        let good = api_claims(now(), now() + 3600);
        assert_eq!(
            verify(&sign(hs256(), good.clone(), "wrong")),
            Err(AuthError::Invalid)
        );
        assert_eq!(
            verify(&sign(
                hs256(),
                api_claims(now() - 7200, now() - 3600),
                SECRET
            )),
            Err(AuthError::Invalid)
        );
        assert_eq!(
            verify(&sign(
                hs256(),
                api_claims(now() + 600, now() + 3600),
                SECRET
            )),
            Err(AuthError::Invalid)
        );
        assert_eq!(
            verify(&sign(Header::new(Algorithm::HS512), good, SECRET)),
            Err(AuthError::Invalid)
        );
        assert_eq!(verify("not-a-token"), Err(AuthError::Invalid));
    }

    #[test]
    fn rejects_another_issuer_even_with_the_right_secret() {
        let mut claims = api_claims(now(), now() + 3600);
        claims["iss"] = json!("someone-else");
        assert_eq!(
            verify(&sign(Header::new(Algorithm::HS256), claims, SECRET)),
            Err(AuthError::Invalid)
        );
    }

    #[test]
    fn genuine_token_without_join_grant_or_room_is_forbidden() {
        for (field, value) in [("roomJoin", json!(false)), ("room", json!(""))] {
            let mut claims = api_claims(now(), now() + 3600);
            claims["video"][field] = value;
            let token = sign(Header::new(Algorithm::HS256), claims, SECRET);
            assert_eq!(verify(&token), Err(AuthError::Forbidden), "{field}");
        }
    }

    #[test]
    fn missing_publish_grant_means_denied() {
        let mut claims = api_claims(now(), now() + 3600);
        claims["video"]
            .as_object_mut()
            .unwrap()
            .remove("canPublish");
        let access = verify(&sign(Header::new(Algorithm::HS256), claims, SECRET)).unwrap();
        assert!(!access.can_publish && access.can_subscribe);
    }
}
