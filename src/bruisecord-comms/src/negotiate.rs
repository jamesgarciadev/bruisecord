//! Turns a browser's SDP offer into a ready-to-run WebRTC peer.
//!
//! The browser offers every audio line it will ever need up front (its mic plus one slot per other
//! participant), so people joining and leaving never triggers another offer/answer round.

use std::net::SocketAddr;
use std::time::Instant;

use str0m::change::SdpOffer;
use str0m::crypto::dtls::DtlsCert;
use str0m::format::Codec;
use str0m::media::{Direction, Mid, Pt};
use str0m::{Candidate, Rtc};

pub struct NegotiatedPeer {
    pub rtc: Rtc,
    /// Lines the server can send other participants on, in offer order.
    pub slots: Vec<Mid>,
    /// Opus payload type agreed for this peer. Browsers don't all use the same number.
    pub opus: Pt,
    pub answer: String,
}

pub struct Negotiator {
    cert: DtlsCert,
    candidates: Vec<SocketAddr>,
    slots_needed: usize,
}

impl Negotiator {
    pub fn new(candidates: Vec<SocketAddr>, max_participants: usize) -> Self {
        // One certificate for the process: generating a key per join would only slow joins down.
        let cert = str0m::crypto::from_feature_flags()
            .dtls_provider
            .generate_certificate()
            .expect("crypto backend can generate a DTLS certificate");
        Self {
            cert,
            candidates,
            slots_needed: max_participants - 1,
        }
    }

    pub fn accept(&self, offer: &str, now: Instant) -> Result<NegotiatedPeer, String> {
        let offer = SdpOffer::from_sdp_string(offer).map_err(|e| format!("unreadable SDP: {e}"))?;

        let mut rtc = Rtc::builder()
            // The browser does all connectivity checks, against addresses known in advance.
            // That removes candidate gathering and trickling from the join entirely.
            .set_ice_lite(true)
            // Packets are forwarded as they arrive. Frame mode would hold them for reordering,
            // which the listener's jitter buffer already does.
            .set_rtp_mode(true)
            .set_dtls_cert(self.cert.clone())
            .clear_codecs()
            .enable_opus(true, false)
            .build(now);
        for addr in &self.candidates {
            let candidate = Candidate::host(*addr, "udp").map_err(|e| e.to_string())?;
            rtc.add_local_candidate(candidate);
        }

        let answer = rtc
            .sdp_api()
            .accept_offer(offer)
            .map_err(|e| e.to_string())?
            .to_sdp_string();

        // str0m only announces media once connected, so the lines are read from its answer.
        let (mut microphones, mut slots) = (0, Vec::new());
        for mid in accepted_audio_mids(&answer) {
            // Directions are from the server's side.
            match rtc.media(mid).map(|media| media.direction()) {
                Some(Direction::SendRecv | Direction::RecvOnly) => microphones += 1,
                Some(Direction::SendOnly) => slots.push(mid),
                Some(Direction::Inactive) | None => {}
            }
        }
        // Listeners get one stream per person, so a second one would be garbled into the first.
        if microphones != 1 {
            return Err(format!(
                "the offer needs exactly 1 sending audio line, got {microphones}"
            ));
        }
        if slots.len() < self.slots_needed {
            return Err(format!(
                "the offer needs {} recvonly audio lines, got {}",
                self.slots_needed,
                slots.len()
            ));
        }
        let opus = rtc
            .codec_config()
            .params()
            .iter()
            .find(|p| p.spec().codec == Codec::Opus)
            .map(|p| p.pt())
            .ok_or("Opus was not negotiated")?;

        Ok(NegotiatedPeer {
            rtc,
            slots,
            opus,
            answer,
        })
    }
}

/// The audio lines of an answer, except those rejected with port 0.
fn accepted_audio_mids(answer: &str) -> impl Iterator<Item = Mid> {
    answer
        .split("\r\nm=")
        .skip(1)
        .filter(|section| section.starts_with("audio ") && !section.starts_with("audio 0 "))
        .filter_map(|section| section.lines().find_map(|line| line.strip_prefix("a=mid:")))
        .map(Mid::from)
}
