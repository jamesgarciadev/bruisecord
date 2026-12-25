//! Signaling messages, sent as JSON text frames over `GET /v1/voice` (WebSocket).

use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ClientMessage {
    /// Must be the first message, and only the first.
    #[serde(rename = "join")]
    Join {
        token: String,
        /// SDP offer: one `sendonly` audio line, plus one `recvonly` line per other participant.
        sdp: String,
        #[serde(default)]
        muted: bool,
    },
    #[serde(rename = "mute")]
    Mute { muted: bool },
    #[serde(rename = "leave")]
    Leave,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Participant {
    /// The Bruisecord user id. Clients resolve display names themselves.
    pub id: String,
    pub muted: bool,
    /// Which of the *recipient's* m-lines carries this person's audio.
    /// `None` when the recipient isn't allowed to subscribe.
    pub mid: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ServerMessage {
    #[serde(rename = "joined")]
    Joined {
        room: String,
        id: String,
        sdp: String,
        participants: Vec<Participant>,
    },
    #[serde(rename = "participant.joined")]
    ParticipantJoined { participant: Participant },
    #[serde(rename = "participant.updated")]
    ParticipantUpdated { id: String, muted: bool },
    #[serde(rename = "participant.left")]
    ParticipantLeft { id: String },
    /// Always the last message: the server closes the socket right after it.
    #[serde(rename = "error")]
    Error { code: ErrorCode, message: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    BadRequest,
    BadOffer,
    Unauthorized,
    Forbidden,
    RoomFull,
    RateLimited,
    JoinTimeout,
    /// The same user joined again elsewhere (one voice channel per user, bible §6.3).
    Replaced,
    /// Media never connected, or stopped arriving.
    MediaLost,
    Internal,
}

impl ServerMessage {
    pub fn error(code: ErrorCode, message: impl Into<String>) -> Self {
        Self::Error {
            code,
            message: message.into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // These pin the wire format documented in docs/rust-comms-design.md.

    #[test]
    fn client_messages_parse_from_the_documented_json() {
        let join = r#"{"type":"join","token":"t","sdp":"v=0"}"#;
        assert!(matches!(
            serde_json::from_str(join).unwrap(),
            ClientMessage::Join { muted: false, .. }
        ));
        let mute = r#"{"type":"mute","muted":true}"#;
        assert!(matches!(
            serde_json::from_str(mute).unwrap(),
            ClientMessage::Mute { muted: true }
        ));
        assert!(matches!(
            serde_json::from_str(r#"{"type":"leave"}"#).unwrap(),
            ClientMessage::Leave
        ));
        assert!(serde_json::from_str::<ClientMessage>(r#"{"type":"nope"}"#).is_err());
    }

    #[test]
    fn server_messages_serialize_to_the_documented_json() {
        let participant = Participant {
            id: "u1".into(),
            muted: false,
            mid: Some("3".into()),
        };
        assert_eq!(
            serde_json::to_value(ServerMessage::ParticipantJoined { participant }).unwrap(),
            json!({"type":"participant.joined","participant":{"id":"u1","muted":false,"mid":"3"}})
        );
        assert_eq!(
            serde_json::to_value(ServerMessage::error(ErrorCode::RoomFull, "full")).unwrap(),
            json!({"type":"error","code":"room_full","message":"full"})
        );
    }
}
