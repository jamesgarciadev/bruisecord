# Five-person call: checklist

**Goal:** five people talk smoothly for 30 minutes, and the sidebar always shows who is really there.

## 1. Choose how people connect

| | **A. Everyone on the home Wi-Fi** | **B. Everyone from their own home** |
|---|---|---|
| How | Direct to this PC | Tailscale, a free private-network app |
| Address to open | `https://192.168.1.222:5173` | `https://<this-pc>.<tailnet>.ts.net` |
| Each guest installs | Our security certificate (section 3) | Tailscale |
| Voice address (`LIVEKIT_NODE_IP`) | `192.168.1.222`, already set | This PC's Tailscale address, to be set |
| Ready? | Yes, if this PC's address hasn't changed | Not yet: Tailscale isn't connected on this PC |

One call uses one route: the voice server gives everyone the same address.

## 2. Before anyone joins (@cd)

- [ ] Close RivaTuner and MSI Afterburner.
- [ ] `ipconfig`: this PC is still `192.168.1.222`, and its network is still set to **Private** in Windows.
      On a Public network the firewall would also let guests reach the database.
- [ ] Set `LIVEKIT_NODE_IP` in `deploy/.env.local` for the chosen route, then recreate the voice server:
      `docker compose -f deploy/compose.dev.yml --env-file deploy/.env.local up -d`
- [ ] `docker logs bruisecord-livekit` shows that address as `nodeIP`.
- [ ] Use private login and voice keys, not the ones committed in the repository (see README).
- [ ] Start the API, then the **built** web app: `vite build`, then `vite preview`. Never the dev
      server: it hands out project files, including the login key.
      Route A only: add `--host 0.0.0.0`.
- [ ] Route B only: `tailscale serve --bg https+insecure://127.0.0.1:5173`. Share only this PC with
      guests, and limit them to TCP 443 and 7881 and UDP 7882.
- [ ] `node tests/e2e/check-no-file-leak.mjs <address guests use>` says "nothing leaked".
- [ ] Do not give guests the seeded `admin`, `mod` or `james` accounts, and change those passwords
      first: they share one password that is published in the repository.
- [ ] Create the server for the call and copy its invite link from the address guests will use.

## 3. Each guest, the day before

- [ ] Route A: install the certificate (`rootCA.pem`) and trust it. README, "Testing on other
      devices", has the phone steps. Remove it after the call. Send only `rootCA.pem`, never
      `rootCA-key.pem`.
- [ ] Route B: install Tailscale and accept the invitation.
- [ ] Open the address, typing `https://` in full, and create an account. Each network address can
      sign up 3 times an hour and log in 5 times a minute.
- [ ] Open the invite link. Use headphones on the day, to avoid echo.

## 4. Five-minute rehearsal: this PC and a phone

Use the same route as the real call. For route B, turn the phone's Wi-Fi off.

- [ ] Both log in, and the phone asks for microphone permission.
- [ ] Join on the PC first and keep talking, then join on the phone. Each hears the other.
- [ ] Mute on the phone, then switch channel. It stays muted and silent.
- [ ] Leave and rejoin. The sidebar is right on both devices.
- [ ] Lock the phone for a minute. Note whether sound continues in both directions.

If anything fails, fix it before inviting people.

## 5. The call (30 minutes)

- [ ] Note the start time, and each person's device, browser and network.
- [ ] Everyone says their name; everyone else confirms they heard it.
- [ ] One person joins late, while the others are talking.
- [ ] One person switches channel quickly, mutes, unmutes, deafens and undeafens.
- [ ] @hermes compares the sidebar with the voice server's list of people every 5 minutes.
- [ ] Write down every dropout, echo, robotic sound or wrong sidebar entry, with the time.

**Known limit:** set the microphone level before joining. Moving it away from normal during a call
does nothing yet.

**Pass:** all five stay for 30 minutes, nobody has to rejoin because of a fault, everyone can hear
everyone, and the sidebar matches every time it is checked.

## 6. Afterwards (@cd)

- [ ] Save the API, voice server and web logs before stopping anything.
- [ ] Stop the servers. Route B: `tailscale serve reset`, and remove the guests' access.
