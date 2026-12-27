// Bruisecord 2-client media spike harness (scratch tooling; served by the Vite dev server).
//
// The CDP driver injects `window.__SPIKE_CONFIG__ = { token, roomName, freq, label }`
// BEFORE page scripts run, then polls `window.__SPIKE__.snapshot()`.
//
// What it proves (per @claude's spike criteria):
//   1. Both clients' inbound audio packetsReceived rises (real media flow, not just signaling).
//   2. Non-zero audio energy (audioLevel on inbound-rtp; the other client's oscillator is audible proof).
//   3. Transport is logged: selected candidate pair candidateType (udp vs tcp). @devops-engineer's
//      rule: TCP-7881-selected => the acceptance artifact is INVALID.
//
// Signaling goes through the app's OWN path: same-origin /livekit (Vite proxy -> livekit:7880),
// exactly like src/lib/livekit.ts. Media goes direct to the IP LiveKit advertises in SDP.
import { Room, RoomEvent, Track } from 'livekit-client'

const cfg = window.__SPIKE_CONFIG__
const state = {
  label: cfg?.label ?? 'unknown',
  status: 'init', // init -> connecting -> connected -> media | error | disconnected
  errors: [],
  events: [],
  audioCtxState: null,
  speakers: [],
  startedAt: Date.now(),
}
window.__SPIKE__ = { state, snapshot: () => snapshot() }

function push(s) {
  state.events.push({ t: Date.now() - state.startedAt, s })
  const el = document.getElementById('log')
  if (el) el.textContent = state.events.slice(-30).map((e) => `${String(e.t).padStart(6)}ms  ${e.s}`).join('\n')
}

// --- capture the RTCPeerConnections livekit-client creates, so we can getStats() them ---
const RealPC = window.RTCPeerConnection
window.__PCS__ = []
if (RealPC) {
  window.RTCPeerConnection = class extends RealPC {
    constructor(...args) {
      super(...args)
      window.__PCS__.push(this)
    }
  }
}

async function collectPcStats() {
  const out = []
  for (const pc of window.__PCS__ ?? []) {
    let stats
    try {
      // a closed/failing PC can make getStats() hang forever — bound it
      stats = await Promise.race([
        pc.getStats(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('getStats timeout')), 3000)),
      ])
    } catch (e) {
      out.push({ error: scrub(String(e?.message ?? e)) })
      continue
    }
    let audio = null
    let transport = null
    const candidates = new Map()
    const pairs = new Map()
    const typeCounts = {}
    stats.forEach((r) => {
      typeCounts[r.type] = (typeCounts[r.type] ?? 0) + 1
      if (r.type === 'inbound-rtp' && (r.kind === 'audio' || r.mediaType === 'audio')) {
        audio ??= { packetsReceived: 0, bytesReceived: 0, packetsLost: 0, jitterSum: 0, audioLevelMax: 0 }
        audio.packetsReceived += r.packetsReceived ?? 0
        audio.bytesReceived += r.bytesReceived ?? 0
        audio.packetsLost += r.packetsLost ?? 0
        if (typeof r.jitter === 'number') audio.jitterSum = Math.max(audio.jitterSum, r.jitter)
        if (typeof r.audioLevel === 'number') audio.audioLevelMax = Math.max(audio.audioLevelMax, r.audioLevel)
      }
      if (r.type === 'transport' && !transport) transport = { selectedCandidatePairId: r.selectedCandidatePairId ?? null, state: r.state ?? null }
      // Edge/Chrome 159 report the new W3C spec names: local-candidate / remote-candidate
      // (old 'candidate' kept for older engines).
      if (r.type === 'candidate' || r.type === 'local-candidate' || r.type === 'remote-candidate') candidates.set(r.id, r)
      if (r.type === 'candidate-pair') pairs.set(r.id, r)
    })
    const buildSelected = (pair) => {
      let rc = candidates.get(pair.remoteCandidateId)
      if (!rc) {
        // spec-name fallback: with a single peer there is exactly one remote-candidate report
        const remotes = [...candidates.values()].filter((c) => c.type === 'remote-candidate')
        if (remotes.length === 1) rc = remotes[0]
      }
      return {
        candidateType: pair.candidateType ?? rc?.candidateType ?? null,
        // candidateType is the ICE candidate type ('host'/'srflx'/'relay') — the UDP/TCP
        // distinction lives in `protocol` (present on pair/new-spec candidate reports).
        protocol: pair.protocol ?? rc?.protocol ?? null,
        state: pair.state ?? null,
        remoteAddress: rc?.address ?? pair.remoteAddress ?? null,
        remotePort: rc?.port ?? pair.remotePort ?? null,
        currentRoundTripTime: pair.currentRoundTripTime ?? null,
        rcKeys: rc ? Object.keys(rc) : null,
      }
    }
    let selected = null
    const pairId = transport?.selectedCandidatePairId
    if (pairId && pairs.has(pairId)) selected = buildSelected(pairs.get(pairId))
    if (!selected) {
      // fallback: any succeeded/nominated pair (diagnostics keep us honest about why)
      for (const pair of pairs.values()) {
        if (pair.state === 'succeeded' || pair.nominated) { selected = buildSelected(pair); break }
      }
    }
    out.push({
      inboundAudio: audio,
      selected,
      transportState: transport?.state ?? null,
      diag: { typeCounts, transportSeen: !!transport, pairCount: pairs.size, candidateCount: candidates.size, selectedId: pairId ?? null },
    })
  }
  return out
}

async function snapshot() {
  return {
    label: state.label,
    status: state.status,
    errors: state.errors,
    audioCtxState: state.audioCtxState,
    speakers: state.speakers,
    events: state.events.slice(-25),
    pcs: await collectPcStats(),
    now: Date.now(),
  }
}

function scrub(s) {
  // never let a JWT (signaling or LiveKit token) leak into logs/results
  return s.replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '***JWT***')
    .replace(/([?&]access_token=)[^&\s]+/g, '$1***')
}

async function main() {
  try {
    if (!cfg?.token) throw new Error('no __SPIKE_CONFIG__.token injected')
    state.status = 'connecting'
    push(`config ok (freq=${cfg.freq}, room=${cfg.roomName})`)

    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    const signaling = `${proto}://${location.host}/livekit` // app's own proxy path (src/lib/livekit.ts)
    const room = new Room()
    window.__ROOM__ = room

    room.on(RoomEvent.Connected, () => { state.status = 'connected'; push('room connected') })
    room.on(RoomEvent.Reconnecting, () => push('reconnecting'))
    room.on(RoomEvent.Reconnected, () => push('reconnected'))
    room.on(RoomEvent.Disconnected, () => { state.status = 'disconnected'; push('disconnected') })
    room.on(RoomEvent.ParticipantConnected, (p) => push(`participant connected: ${p.identity}`))
    room.on(RoomEvent.ParticipantDisconnected, (p) => push(`participant disconnected: ${p.identity}`))
    room.on(RoomEvent.TrackSubscribed, (track, _pub, p) => {
      push(`subscribed ${track.kind} from ${p.identity}`)
      if (track.kind === 'audio') {
        try { track.attach() } catch { /* element attach is best-effort */ }
        state.status = 'media'
        push('MEDIA: first remote audio track subscribed')
      }
    })
    room.on(RoomEvent.ActiveSpeakersChanged, (spk) => { state.speakers = spk.map((s) => s.identity) })

    await room.connect(signaling, cfg.token)
    push('connect() resolved')

    // synthesized mic: a steady sine at cfg.freq — the OTHER client measures this as audio energy
    const ctx = new AudioContext()
    if (ctx.state === 'suspended') { try { await ctx.resume() } catch { /* flagged in snapshot */ } }
    state.audioCtxState = ctx.state
    const osc = ctx.createOscillator()
    osc.type = 'sine'
    osc.frequency.value = cfg.freq
    const gain = ctx.createGain()
    gain.gain.value = 0.15
    const dest = ctx.createMediaStreamDestination()
    osc.connect(gain)
    gain.connect(dest)
    osc.start()
    const track = dest.stream.getAudioTracks()[0]
    await room.localParticipant.publishTrack(track, { source: Track.Source.Microphone })
    push(`published synth audio (${cfg.freq} Hz, ctx=${ctx.state})`)

    // retry resume if the context stayed suspended (autoplay policy hiccup)
    setInterval(() => {
      if (ctx.state === 'suspended') ctx.resume().then(() => { state.audioCtxState = ctx.state; push('audio ctx resumed') }).catch(() => undefined)
    }, 2000)
  } catch (e) {
    state.status = 'error'
    state.errors.push(scrub(String(e?.message ?? e)))
    push(`ERROR: ${scrub(String(e?.message ?? e))}`)
  }
}

main()