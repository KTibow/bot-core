# drop-lol

Join a [drop.lol](https://drop.lol) room from the command line and receive or send files.
drop.lol's web app is a peer-to-peer file drop: a small server relays presence and
signalling over a WebSocket, and files move over a WebRTC data channel between peers.
This is a stand-alone client for that protocol; it does not need a browser.

Source of the site: https://github.com/mat-sz/filedrop (linked from drop.lol's footer).
The protocol below was read off the site's own JavaScript bundle
(`https://drop.lol/assets/clsx-fQbeUR8t.js`).

## Usage

```sh
pnpm install   # node-datachannel; prebuilt binary per platform
node dropjoin.mjs <room> [options]
```

`<room>` is the code in the link, e.g. `https://drop.lol/ABCDE` → `ABCDE`.

| option | what it does |
| --- | --- |
| `--name <name>` | name shown in the room (default `dropjoin`) |
| `--out <dir>` | folder received files are saved to (default current folder) |
| `--send <file>` | send a file to the others in the room (the first time someone else is there) |
| `--to <name\|id>` | with `--send`: send only to that client (default: everyone else in the room) |
| `--once` | exit after one file is saved or sent |
| `--list` | print who is in the room and exit |
| `--timeout <sec>` | give up after this many seconds (default: stay until Ctrl-C) |

Examples:

```sh
# wait in a room and save whatever anyone sends (stay until Ctrl-C)
node dropjoin.mjs ABCDE --name bot --out ~/Downloads

# wait for one file and exit
node dropjoin.mjs ABCDE --out ~/Downloads --once

# send a file to everyone else in the room, exit when it is delivered
node dropjoin.mjs ABCDE --name bot --send report.pdf --once
```

When a file arrives it is accepted automatically and written to `--out`
(same name gets ` (1)` appended rather than overwriting). The terminal prints
who joins the room, each offer, and each saved/sent file.

## How the protocol works

All messages are JSON over one WebSocket, `wss://drop.lol/ws` (the site's own
client uses the same).

1. On open, send `{type:"initialize", secret:<64 random chars>, publicKey:<RSA-OAEP-2048 JWK as a JSON string>}`.
   The server requires encryption (`requireCrypto: true` on its `appInfo`).
2. The server answers `appInfo` (name, `maxSize`, `abuseEmail`) and `clientInfo`
   (`clientId`, `suggestedClientName`, `localNetworks`, `rtcConfiguration` with
   STUN/TURN servers and temporary TURN credentials).
3. Send `{type:"clientName", clientName}`, then
   `{type:"networkName", networkName:"<room>", deviceType:"desktop"}`.
   The room name is the path in `drop.lol/<room>`; the site generates 5-character
   codes from `CEFGHJKMNPQRTVWXY`. Use one like that: with a longer name (13 characters) the server
   never put anyone in the room and said nothing.
4. The server sends `{type:"network", clients:[{clientId, clientName, publicKey, deviceType, ...}]}`
   on every join or leave. A client is known by its `clientId` (64 hex chars).
5. Messages to a particular client carry `targetId`. If the target has a
   `publicKey` (every current client does), the message is wrapped:
   `{type:"encrypted", targetId, payload}`, where `payload` is base64 of
   `rsa_oaep(aes256_key, 256 bytes) || iv(12) || aes-256-gcm(json(ciphertext+tag))`.
   The receiver unwraps with its private key; the server adds `clientId` of the
   sender to what it relays.
6. **Sending a file:**
   - sender → target: `{type:"transfer", transferId, fileName, fileSize, fileType, preview?}`
   - target → sender: `{type:"action", transferId, action:"accept"}` (or `"cancel"`)
   - the two then trade WebRTC signalling through the same relay:
     `{type:"rtcDescription", transferId, data:{type:"offer"|"answer", sdp}}` and
     `{type:"rtcCandidate", transferId, data:{candidate, sdpMid, sdpMLineIndex}}`
   - the sender creates the data channel `sendDataChannel` and sends the file as
     binary chunks; the receiver collects them and, once it has `fileSize` bytes,
     closes the channel. The sender treats the channel closing as success.
   The server never sees the file; it only relays the JSON.
7. Other message types: `ping` (reply with `{type:"ping", timestamp}`), `chat`,
   `error`, `disconnected` (close the socket and reconnect).

`node-datachannel` supplies the WebRTC stack (`RTCPeerConnection` is not in Node).
Its native API auto-answers an incoming offer: calling
`setRemoteDescription(offer, 'Offer')` triggers `onLocalDescription` with the answer,
and the initiator feeds that answer back with `setRemoteDescription(answer, 'Answer')`.

## Files

- `dropjoin.mjs` — the whole client.
- `package.json` — depends on `node-datachannel` (and `playwright-core` as a dev
  dependency, used only to test against a real Chromium client).

## Tests

`dropjoin.mjs` → `dropjoin.mjs` in a room: 300,000 bytes sent,
received file byte-identical (`cmp`). `--list`, room join/leave updates, file save
and duplicate-name handling also exercised.

Browser interop was checked against the real drop.lol page in headless Chromium
(`playwright-core`, system `/usr/bin/chromium`):
- browser → CLI: the page's file picker sent `browser.txt`; the CLI accepted and
  saved it (43 bytes, identical to the original).
- CLI → browser: the CLI offered `cli-send.txt`; the page showed it as Incoming,
  clicking Accept completed the transfer (COMPLETE) and the browser fired its
  `cli-send.txt` download.
In both directions the page listed the CLI under its `--name` in the room.
