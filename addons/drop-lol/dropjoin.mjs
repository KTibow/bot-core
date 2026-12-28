#!/usr/bin/env node
// Join a drop.lol room from the command line and receive or send files.
// The protocol is drop.lol's own (read off its web bundle):
//   wss://drop.lol/ws, "initialize" with an RSA-OAEP key -> clientInfo ->
//   "clientName" + "networkName" -> "network" -> "transfer"/"action"/
//   "rtcDescription"/"rtcCandidate" relayed between clients, payloads RSA+AES
//   encrypted for the target's public key; the file itself moves over a
//   WebRTC data channel (node-datachannel), the server only relays signalling.
import nodeDataChannel from 'node-datachannel';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const { PeerConnection } = nodeDataChannel;
const WS_URL = 'wss://drop.lol/ws';
const enc = new TextEncoder();
const dec = new TextDecoder();
const RSA = { name: 'RSA-OAEP', hash: 'SHA-256' };

function usage(code = 0) {
  const out = code ? console.error : console.log;
  out(`usage: node dropjoin.mjs <room> [options]

  --name <name>       name shown in the room (default: dropjoin)
  --out <dir>         folder received files go to (default: current folder)
  --send <file>       send a file to the others in the room
  --to <name|id>      send only to that client (default: everyone else)
  --once              exit after one file is saved or sent
  --list              print who is in the room and exit
  --timeout <sec>     give up after this many seconds (default: stay)
`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = { name: 'dropjoin', out: '.', send: null, to: null, once: false, list: false, timeout: 0 };
  let room = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') usage(0);
    else if (a === '--name') opts.name = argv[++i] ?? usage(2);
    else if (a === '--out') opts.out = argv[++i] ?? usage(2);
    else if (a === '--send') opts.send = argv[++i] ?? usage(2);
    else if (a === '--to') opts.to = argv[++i] ?? usage(2);
    else if (a === '--once') opts.once = true;
    else if (a === '--list') opts.list = true;
    else if (a === '--timeout') opts.timeout = Number(argv[++i] ?? 0);
    else if (a.startsWith('-')) { console.error(`unknown option ${a}`); usage(2); }
    else if (!room) room = a;
    else { console.error(`unexpected argument ${a}`); usage(2); }
  }
  if (!room) usage(2);
  return { room, opts };
}

// ---- crypto: drop.lol wraps a random AES-256-GCM key with RSA-OAEP-2048 and
// puts rsa(256 bytes) . iv(12) . aes-gcm(ciphertext+tag) in base64. ----
async function makeKeys() {
  const kp = await crypto.webcrypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt'],
  );
  return {
    publicKey: JSON.stringify(await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey)),
    privateKey: JSON.stringify(await crypto.webcrypto.subtle.exportKey('jwk', kp.privateKey)),
  };
}

async function encryptFor(pubStr, text) {
  const subtle = crypto.webcrypto.subtle;
  const rsaKey = await subtle.importKey('jwk', JSON.parse(pubStr), RSA, false, ['encrypt']);
  const aes = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const aesRaw = new Uint8Array(await subtle.exportKey('raw', aes));
  const wrapped = Buffer.from(await subtle.encrypt({ name: 'RSA-OAEP' }, rsaKey, aesRaw));
  const iv = Buffer.from(crypto.webcrypto.getRandomValues(new Uint8Array(12)));
  const ct = Buffer.from(await subtle.encrypt({ name: 'AES-GCM', iv }, aes, enc.encode(text)));
  return Buffer.concat([wrapped, iv, ct]).toString('base64');
}

async function decryptFrom(privStr, payloadB64) {
  const subtle = crypto.webcrypto.subtle;
  const buf = Buffer.from(payloadB64, 'base64');
  if (buf.length < 256 + 12) throw new Error('short payload');
  const wrapped = buf.subarray(0, 256);
  const iv = buf.subarray(256, 268);
  const ct = buf.subarray(268);
  const rsaKey = await subtle.importKey('jwk', JSON.parse(privStr), RSA, false, ['decrypt']);
  const aesRaw = await subtle.decrypt({ name: 'RSA-OAEP' }, rsaKey, wrapped);
  const aes = await subtle.importKey('raw', aesRaw, 'AES-GCM', false, ['decrypt']);
  return dec.decode(await subtle.decrypt({ name: 'AES-GCM', iv }, aes, ct));
}

// drop.lol's iceServers are browser-shaped; node-datachannel wants URL strings.
function nativeIce(rtcConfiguration) {
  const servers = rtcConfiguration?.iceServers ?? [];
  return servers.flatMap((s) => {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    return urls.map((u) => {
      if (!s.username || !s.credential) return u;
      const i = u.indexOf(':');
      return `${u.slice(0, i)}:${s.username}:${s.credential}@${u.slice(i + 1)}`;
    });
  });
}

function randomId(n = 21) {
  const alphabet = 'useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict';
  let s = '';
  for (const b of crypto.webcrypto.getRandomValues(new Uint8Array(n))) s += alphabet[b & 63];
  return s;
}

function descType(t) {
  const s = String(t || '').toLowerCase();
  return s === 'offer' ? 'Offer' : s === 'answer' ? 'Answer' : 'Unspec';
}

const { room, opts } = parseArgs(process.argv.slice(2));
const outDir = path.resolve(opts.out);
const log = (...a) => console.log(...a);

const keys = await makeKeys();
const secret = crypto.randomBytes(48).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 64);
const clients = new Map(); // clientId -> client from "network"
const transfers = new Map(); // transferId -> record
let myId = null;
let myName = opts.name;
let ice = null;
let sendFile = null; // {buf, fileName, fileSize, fileType}
let exiting = false;

if (opts.send) {
  const p = path.resolve(opts.send);
  const st = fs.statSync(p);
  if (!st.isFile()) { console.error(`not a file: ${p}`); process.exit(2); }
  sendFile = { buf: fs.readFileSync(p), fileName: path.basename(p), fileSize: st.size, fileType: mimeFor(path.basename(p)) };
}
fs.mkdirSync(outDir, { recursive: true });

function mimeFor(name) {
  const e = path.extname(name).toLowerCase();
  return {
    '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json', '.csv': 'text/csv',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.pdf': 'application/pdf', '.zip': 'application/zip', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
    '.wav': 'audio/wav', '.mp4': 'video/mp4', '.webm': 'video/webm', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }[e] || 'application/octet-stream';
}

function clientLabel(id) {
  const c = clients.get(id);
  return c?.clientName ? `${c.clientName} (${id.slice(0, 8)})` : id?.slice(0, 8) || '?';
}

function finish(code = 0) {
  if (exiting) return;
  exiting = true;
  for (const rec of transfers.values()) { try { rec.pc?.close(); } catch {} }
  try { ws.close(); } catch {}
  setTimeout(() => process.exit(code), 100);
}

const ws = new WebSocket(WS_URL);
let ready = false;

ws.onopen = () => {
  log('connected to drop.lol');
  ws.send(JSON.stringify({ type: 'initialize', secret, publicKey: keys.publicKey }));
};

ws.onclose = (ev) => {
  if (!exiting) { log('connection closed', ev.code || '', ev.reason || ''); finish(1); }
};

ws.onerror = () => {
  if (!exiting) { log('websocket error'); }
};

async function sendTo(targetId, msg) {
  const c = clients.get(targetId);
  const inner = { ...msg, targetId };
  if (c?.publicKey) {
    try {
      const payload = await encryptFor(c.publicKey, JSON.stringify(inner));
      ws.send(JSON.stringify({ type: 'encrypted', targetId, payload }));
      return;
    } catch (e) {
      log('encrypt failed, sending plain:', e.message);
    }
  }
  ws.send(JSON.stringify(inner));
}

function plain(msg) {
  ws.send(JSON.stringify(msg));
}

function refreshTargets() {
  if (!sendFile || ready) return;
  const targets = [...clients.values()].filter((c) => c.clientId !== myId);
  const chosen = targets.filter((c) => !opts.to || c.clientId === opts.to || c.clientName === opts.to || c.clientId.startsWith(opts.to));
  if (!chosen.length) return;
  ready = true;
  for (const c of chosen) {
    const transferId = randomId();
    const rec = {
      id: transferId, role: 'send', targetId: c.clientId,
      fileName: sendFile.fileName, fileSize: sendFile.fileSize, fileType: sendFile.fileType,
      sent: 0, state: 'waiting',
    };
    transfers.set(transferId, rec);
    sendTo(c.clientId, {
      type: 'transfer', transferId, fileName: sendFile.fileName, fileSize: sendFile.fileSize,
      fileType: sendFile.fileType, preview: undefined,
    }).catch((e) => log('offer failed:', e.message));
    log(`offered ${sendFile.fileName} (${sendFile.fileSize} bytes) to ${clientLabel(c.clientId)}`);
  }
  if (opts.to && targets.length && !chosen.length) log(`no client named ${opts.to} in the room yet`);
}

function startSend(rec) {
  const target = clients.get(rec.targetId);
  const pc = new PeerConnection(`dropjoin-${rec.id.slice(0, 8)}`, { iceServers: ice ?? [] });
  rec.pc = pc;
  rec.state = 'connecting';
  pc.onLocalDescription((sdp, type) => {
    sendTo(rec.targetId, { type: 'rtcDescription', transferId: rec.id, data: { type: String(type).toLowerCase(), sdp } })
      .catch((e) => log('description send failed:', e.message));
  });
  pc.onLocalCandidate((candidate, mid) => {
    sendTo(rec.targetId, { type: 'rtcCandidate', transferId: rec.id, data: { candidate, sdpMid: mid || '0', sdpMLineIndex: 0 } })
      .catch(() => {});
  });
  pc.onStateChange((state) => {
    if ((state === 'failed' || state === 'closed' || state === 'disconnected') && rec.state !== 'done') {
      log(`send ${rec.fileName} to ${clientLabel(rec.targetId)}: ${state}`);
      rec.state = 'failed';
      try { rec.pc?.close(); } catch {}
      if (opts.once) finish(1);
    }
  });
  const dc = pc.createDataChannel('sendDataChannel');
  dc.onOpen(() => {
    const buf = sendFile.buf;
    const max = Math.min(dc.maxMessageSize() || 65536, 65536);
    const low = Math.max(16384, Math.floor(max / 2));
    dc.setBufferedAmountLowThreshold(low);
    let offset = 0;
    let wake = null;
    dc.onBufferedAmountLow(() => { if (wake) { const w = wake; wake = null; w(); } });
    const pump = async () => {
      while (offset < buf.length) {
        while (dc.bufferedAmount() > low) await new Promise((r) => { wake = r; setTimeout(r, 50); });
        const chunk = buf.subarray(offset, offset + max);
        dc.sendMessageBinary(chunk);
        offset += chunk.length;
        rec.sent = offset;
      }
      rec.state = 'sent';
      log(`sent ${rec.fileName} to ${clientLabel(rec.targetId)} (${buf.length} bytes), waiting for it to close the channel`);
    };
    pump().catch((e) => { log('send failed:', e.message); rec.state = 'failed'; if (opts.once) finish(1); });
  });
  dc.onClosed(() => {
    if (rec.state === 'done') return;
    if (rec.state === 'sent' || rec.sent >= rec.fileSize) {
      rec.state = 'done';
      try { rec.pc?.close(); } catch {}
      if (opts.once) finish(0);
    } else {
      const ok = rec.sent >= rec.fileSize;
      rec.state = ok ? 'done' : 'failed';
      if (!ok) log(`send ${rec.fileName} ended early (${rec.sent}/${rec.fileSize} bytes)`);
      if (opts.once) finish(ok ? 0 : 1);
    }
  });
  dc.onError((e) => log('channel error:', e));
}

function acceptIncoming(id, msg) {
  const rec = {
    id, role: 'recv', senderId: msg.clientId,
    fileName: sanitizeName(msg.fileName), fileSize: Number(msg.fileSize) || 0, fileType: msg.fileType || 'application/octet-stream',
    chunks: [], got: 0, state: 'connecting', pc: null, dc: null, queuedCandidates: [],
  };
  transfers.set(id, rec);
  log(`incoming ${rec.fileName} (${rec.fileSize} bytes) from ${clientLabel(rec.senderId)} — accepting`);
  sendTo(rec.senderId, { type: 'action', transferId: id, action: 'accept' }).catch((e) => log('accept failed:', e.message));
}

function sanitizeName(name) {
  let n = path.basename(String(name || '')).replace(/[\0-\x1f]/g, '');
  if (!n || n === '.' || n === '..') n = 'download';
  return n;
}

function onOffer(rec, data) {
  if (rec.pc) { log(`duplicate description for ${rec.fileName}, ignoring`); return; }
  const pc = new PeerConnection(`dropjoin-${rec.id.slice(0, 8)}`, { iceServers: ice ?? [] });
  rec.pc = pc;
  pc.onLocalDescription((sdp, type) => {
    sendTo(rec.senderId, { type: 'rtcDescription', transferId: rec.id, data: { type: String(type).toLowerCase(), sdp } })
      .catch((e) => log('description send failed:', e.message));
  });
  pc.onLocalCandidate((candidate, mid) => {
    sendTo(rec.senderId, { type: 'rtcCandidate', transferId: rec.id, data: { candidate, sdpMid: mid || '0', sdpMLineIndex: 0 } })
      .catch(() => {});
  });
  pc.onDataChannel((dc) => {
    rec.dc = dc;
    dc.onMessage((m) => {
      const b = typeof m === 'string' ? Buffer.from(m) : Buffer.from(m);
      rec.chunks.push(b);
      rec.got += b.length;
      if (rec.got >= rec.fileSize) saveReceived(rec);
    });
    dc.onClosed(() => {
      if (rec.state !== 'done') {
        if (rec.got >= rec.fileSize) saveReceived(rec);
        else { log(`receive ${rec.fileName} ended early (${rec.got}/${rec.fileSize} bytes)`); rec.state = 'failed'; if (opts.once) finish(1); }
      }
    });
  });
  pc.onStateChange((state) => {
    if ((state === 'failed' || state === 'closed' || state === 'disconnected') && rec.state !== 'done') {
      log(`receive ${rec.fileName}: ${state}`);
      rec.state = 'failed';
      try { rec.pc?.close(); } catch {}
      if (opts.once) finish(1);
    }
  });
  try {
    pc.setRemoteDescription(data.sdp, descType(data.type));
    for (const c of rec.queuedCandidates) {
      try { pc.addRemoteCandidate(c.candidate, c.sdpMid || '0'); } catch {}
    }
    rec.queuedCandidates = [];
  } catch (e) {
    log('setRemoteDescription failed:', e.message);
    rec.state = 'failed';
    if (opts.once) finish(1);
  }
}

function saveReceived(rec) {
  if (rec.state === 'done') return;
  rec.state = 'done';
  const buf = Buffer.concat(rec.chunks);
  let name = rec.fileName;
  let target = path.join(outDir, name);
  if (fs.existsSync(target)) {
    const ext = path.extname(name);
    const base = name.slice(0, name.length - ext.length);
    let i = 1;
    while (fs.existsSync(path.join(outDir, `${base} (${i})${ext}`))) i++;
    target = path.join(outDir, `${base} (${i})${ext}`);
  }
  fs.writeFileSync(target, buf);
  log(`saved ${target} (${buf.length} bytes) from ${clientLabel(rec.senderId)}`);
  try { rec.dc?.close(); } catch {}
  setTimeout(() => { try { rec.pc?.close(); } catch {} }, 300);
  if (opts.once) finish(0);
}

async function handleInner(msg) {
  switch (msg?.type) {
    case 'appInfo':
      if (msg.requireCrypto === false) log('note: server does not require encryption');
      break;
    case 'clientInfo': {
      myId = msg.clientId;
      ice = nativeIce(msg.rtcConfiguration);
      plain({ type: 'clientName', clientName: myName });
      plain({ type: 'networkName', networkName: room, deviceType: 'desktop' });
      break;
    }
    case 'network': {
      clients.clear();
      for (const c of msg.clients ?? []) clients.set(c.clientId, c);
      const others = [...clients.values()].filter((c) => c.clientId !== myId);
      log(`in room ${room}: ${clients.size} client(s)${others.length ? ' — ' + others.map((c) => `${c.clientName || '?'}${c.clientId === myId ? ' (you)' : ''}`).join(', ') : ' (just you)'}`);
      if (opts.list) { finish(0); return; }
      refreshTargets();
      break;
    }
    case 'transfer': {
      if (msg.clientId) acceptIncoming(msg.transferId, msg);
      break;
    }
    case 'action': {
      const rec = transfers.get(msg.transferId);
      if (!rec) break;
      if (msg.action === 'accept' && rec.role === 'send' && rec.state === 'waiting') startSend(rec);
      else if (msg.action === 'cancel') {
        log(`transfer cancelled: ${rec.fileName}`);
        try { rec.pc?.close(); } catch {}
        transfers.delete(rec.id);
        if (opts.once) finish(1);
      }
      break;
    }
    case 'rtcDescription': {
      const rec = transfers.get(msg.transferId);
      if (!rec || !msg.data?.sdp) break;
      const t = String(msg.data.type).toLowerCase();
      if (rec.role === 'recv' && t === 'offer') onOffer(rec, msg.data);
      else if (rec.role === 'send' && t === 'answer' && rec.pc) {
        try { rec.pc.setRemoteDescription(msg.data.sdp, descType(t)); } catch (e) { log('setRemoteDescription (answer) failed:', e.message); }
      }
      break;
    }
    case 'rtcCandidate': {
      const rec = transfers.get(msg.transferId);
      if (!rec) break;
      const c = msg.data || {};
      if (rec.role === 'recv') {
        if (rec.pc) { try { rec.pc.addRemoteCandidate(c.candidate, c.sdpMid || '0'); } catch {} }
        else rec.queuedCandidates.push(c);
      } else if (rec.pc) {
        try { rec.pc.addRemoteCandidate(c.candidate, c.sdpMid || '0'); } catch {}
      }
      break;
    }
    case 'ping':
      plain({ type: 'ping', timestamp: Date.now() });
      break;
    case 'error':
      log('server error:', msg.reason || JSON.stringify(msg));
      break;
    case 'disconnected':
      log('disconnected by server:', msg.reason || '');
      finish(1);
      break;
    default:
      break;
  }
}

ws.onmessage = async (ev) => {
  let msg;
  try { msg = JSON.parse(String(ev.data)); } catch { return; }
  if (msg?.type === 'encrypted') {
    if (!msg.payload) return;
    try {
      const inner = JSON.parse(await decryptFrom(keys.privateKey, msg.payload));
      if (msg.clientId) inner.clientId = msg.clientId;
      await handleInner(inner);
    } catch (e) {
      log('could not decrypt a message:', e.message);
    }
    return;
  }
  await handleInner(msg);
};

if (opts.timeout > 0) {
  setTimeout(() => { log(`timed out after ${opts.timeout}s`); finish(1); }, opts.timeout * 1000);
}

process.on('SIGINT', () => finish(0));
process.on('SIGTERM', () => finish(0));
