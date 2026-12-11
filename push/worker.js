// nonotake push: a tiny Cloudflare Worker that sends reminder notifications to the home-screen app.
// It keeps, per phone, the push subscription and the upcoming timed reminders (id, time, title, first line).
// A cron trigger runs it every minute and sends what is due. No dependencies: Web Push (RFC 8291 + VAPID RFC 8292) with WebCrypto.
// Needs: a KV namespace bound as NN, and a cron trigger "* * * * *". The VAPID keys are made on first use and kept in KV.

const ALLOW = ['https://cassioandro.github.io', 'http://localhost:8765'];
const SUBJECT = 'https://cassioandro.github.io/nonotake/';

const te = new TextEncoder();
const b64u = buf => { const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf); let s = ''; for (const c of u) s += String.fromCharCode(c); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const ub64u = s => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
async function hmac(key, data) { const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); return new Uint8Array(await crypto.subtle.sign('HMAC', k, data)); }

async function vapid(env) {
  let v = await env.NN.get('vapid', 'json');
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    v = { pub: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)), jwk: await crypto.subtle.exportKey('jwk', kp.privateKey) };
    await env.NN.put('vapid', JSON.stringify(v));
  }
  return v;
}

async function vapidAuth(v, endpoint) {
  const aud = new URL(endpoint).origin;
  const head = b64u(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(te.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SUBJECT })));
  const key = await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(head + '.' + body));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${v.pub}`;
}

// RFC 8291 aes128gcm, one record
export async function encrypt(sub, payload) {
  const uaPub = ub64u(sub.keys.p256dh), auth = ub64u(sub.keys.auth);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const ua = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: ua }, as.privateKey, 256));
  const prkKey = await hmac(auth, shared);
  const ikm = (await hmac(prkKey, cat(te.encode('WebPush: info\0'), uaPub, asPub, new Uint8Array([1])))).slice(0, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, cat(te.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, cat(te.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const k = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, k, cat(te.encode(payload), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return cat(salt, rs, new Uint8Array([65]), asPub, ct);
}

async function send(env, v, sub, msg) {
  const body = await encrypt(sub, JSON.stringify(msg));
  const r = await fetch(sub.endpoint, { method: 'POST', body, headers: {
    'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high', Topic: String(msg.id || 'nn').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'nn',
    Authorization: await vapidAuth(v, sub.endpoint) } });
  return r.status;
}

// everything lives in one KV value: { [device]: { sub, rems:[{id,at,title,body}] } } (a single read per minute stays far inside the free plan)
const load = async env => (await env.NN.get('all', 'json')) || {};
const store = (env, all) => env.NN.put('all', JSON.stringify(all));

// a short record for /state: the last sends (time due, time sent, Apple's answer) and the last cron run
async function log(env, res) {
  const l = (await env.NN.get('log', 'json')) || [];
  await env.NN.put('log', JSON.stringify(res.concat(l).slice(0, 20)));
}
const tr = t => t ? new Date(t).toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul' }) : null;
async function state(env) {
  const all = await load(env), now = Date.now(), beat = await env.NN.get('beat', 'json'), l = (await env.NN.get('log', 'json')) || [];
  return { now: tr(now), lastCron: tr(beat), cronAgoMin: beat ? Math.round((now - beat) / 6e4) : null,
    phones: Object.values(all).map(d => ({ waiting: (d.rems || []).map(r => ({ at: tr(r.at), claimed: tr(r.claim) })), sentCount: Object.keys(d.sent || {}).length })),
    lastSends: l.map(x => ({ due: tr(x.at), sent: tr(x.sent), late_s: Math.round((x.sent - x.at) / 1000), apple: x.st })) };
}

function cors(req) {
  const o = req.headers.get('Origin') || '';
  return { 'Access-Control-Allow-Origin': ALLOW.includes(o) ? o : ALLOW[0], 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' };
}
const json = (req, x, s = 200) => new Response(JSON.stringify(x), { status: s, headers: { 'Content-Type': 'application/json', ...cors(req) } });

// Cron runs once a minute (a few seconds after :00). To land on the exact second, each run claims every
// reminder due before the next run, waits for its moment with a timer (waiting costs no CPU) and sends it.
// A claimed reminder stays stored until it is sent: if a run is cut short, the next run sends it.
async function due(env) {
  const all = await load(env), now = Date.now(), until = now + 62000, jobs = [];
  for (const [dev, d] of Object.entries(all)) for (const r of d.rems || []) {
    if (r.at > until || (r.claim && now - r.claim < 90000)) continue;
    r.claim = now;
    jobs.push({ dev, sub: d.sub, r: { ...r }, late: now - r.at > 864e5 });
  }
  if (!jobs.length) return;
  await store(env, all);
  const v = await vapid(env), done = [], gone = new Set(), res = [];
  await Promise.all(jobs.map(async j => {
    if (!j.late) {
      const wait = j.r.at - Date.now();
      if (wait > 0) await new Promise(ok => setTimeout(ok, wait));
      const st = await send(env, v, j.sub, { id: j.r.id, title: j.r.title, body: j.r.body }).catch(() => 0);
      res.push({ at: j.r.at, sent: Date.now(), st });
      if (st === 404 || st === 410) { gone.add(j.dev); return; }
      if (!(st >= 200 && st < 300) && st !== 400 && st !== 413) return; // try again on the next run
    }
    done.push(j); // a reminder more than a day late is dropped quietly
  }));
  const fresh = await load(env), t = Date.now();
  await log(env, res);
  for (const j of done) { const d = fresh[j.dev]; if (!d) continue; const k = j.r.id + '@' + j.r.at;
    d.rems = (d.rems || []).filter(r => r.id + '@' + r.at !== k); (d.sent = d.sent || {})[k] = t; }
  for (const dev of gone) delete fresh[dev];
  await store(env, fresh);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    if (url.pathname === '/key') return json(req, { key: (await vapid(env)).pub });
    if (url.pathname === '/state') return new Response(JSON.stringify(await state(env), null, 1), { headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors(req) } });
    if (req.method === 'POST' && (url.pathname === '/sync' || url.pathname === '/test')) {
      let x; try { x = await req.json(); } catch (e) { return json(req, { ok: false }, 400); }
      const dev = String(x.dev || '').slice(0, 40);
      if (!dev || !x.sub || !x.sub.endpoint || !x.sub.keys) return json(req, { ok: false }, 400);
      const sub = { endpoint: String(x.sub.endpoint), keys: { p256dh: String(x.sub.keys.p256dh), auth: String(x.sub.keys.auth) } };
      if (!/^https:\/\//.test(sub.endpoint)) return json(req, { ok: false }, 400);
      if (url.pathname === '/test') { const st = await send(env, await vapid(env), sub, { id: 'test', title: 'nonotake', body: String(x.body || '').slice(0, 120) || '🔔' }).catch(e => 0); return json(req, { ok: st >= 200 && st < 300, status: st }); }
      const rems = (Array.isArray(x.rems) ? x.rems : []).slice(0, 300).filter(r => r && r.id && +r.at > 0)
        .map(r => ({ id: String(r.id).slice(0, 40), at: +r.at, title: String(r.title || '').slice(0, 120), body: String(r.body || '').slice(0, 200) }));
      const all = await load(env), sent = {}, old = (all[dev] && all[dev].sent) || {}, now = Date.now();
      for (const [k, t] of Object.entries(old)) if (now - t < 2 * 864e5) sent[k] = t;
      const claims = {}; for (const r of (all[dev] && all[dev].rems) || []) if (r.claim) claims[r.id + '@' + r.at] = r.claim;
      const left = rems.filter(r => !sent[r.id + '@' + r.at]).map(r => claims[r.id + '@' + r.at] ? { ...r, claim: claims[r.id + '@' + r.at] } : r);
      if (left.length || Object.keys(sent).length) all[dev] = { sub, rems: left, sent }; else delete all[dev];
      await store(env, all);
      return json(req, { ok: true, n: rems.length });
    }
    return new Response('nonotake push', { headers: cors(req) });
  },
  // awaited here, not in waitUntil: waitUntil work is cut off 30 s after the event, the cron handler itself may run for minutes
  async scheduled(ev, env, ctx) {
    // a heartbeat every 5 minutes, so /state shows the cron is alive (every minute would pass the free plan's 1000 writes a day)
    if (new Date(ev.scheduledTime || Date.now()).getUTCMinutes() % 5 === 0) await env.NN.put('beat', JSON.stringify(Date.now()));
    await due(env);
  },
};
