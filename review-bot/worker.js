// Chess Coach — review bot (Cloudflare Worker)
//
// What it does, for one request from your Chess Coach site:
//   1. signs in to chess.com like a browser does (login page -> security token -> login form),
//      using the email + password you typed on the site, OR uses a session cookie you pasted;
//   2. opens the same Game Review connection the chess.com website uses and sends your game;
//   3. sends back what chess.com answered.
// Nothing is saved: your email, password and cookies only live for this one request.
// There is no password or cookie anywhere in this file.

const WWW_DEFAULT = "https://www.chess.com";
const REVIEW_DEFAULT = "https://analysis.chess.com/v2/game-review";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });

class BotError extends Error { constructor(msg, code) { super(msg); this.code = code; } }
let trace = [];
const note = (t) => trace.push(t);
const hex = (b, n = 48) => [...b.subarray(0, n)].map((x) => x.toString(16).padStart(2, "0")).join(" ");

// ---------- cookies ----------
function setCookies(res) {
  const h = res.headers;
  if (typeof h.getSetCookie === "function") return h.getSetCookie();
  if (typeof h.getAll === "function") { try { return h.getAll("Set-Cookie"); } catch (e) {} }
  const one = h.get("Set-Cookie"); return one ? one.split(/,(?=\s*[A-Za-z0-9_\-]+=)/) : [];
}
function keepCookies(jar, res) {
  for (const c of setCookies(res)) {
    const pair = c.split(";")[0]; const i = pair.indexOf("=");
    if (i > 0) { const k = pair.slice(0, i).trim(), v = pair.slice(i + 1).trim(); if (v === "" || /^deleted$/i.test(v)) jar.delete(k); else jar.set(k, v); }
  }
}
const cookieHeader = (jar) => [...jar].map(([k, v]) => k + "=" + v).join("; ");

// ---------- sign in like the website ----------
async function login(www, email, password) {
  const jar = new Map();
  const base = { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" };
  // 1. the real login page, for its cookies and hidden security token
  const page = await fetch(www + "/login", { headers: { ...base, Accept: "text/html" }, redirect: "manual" });
  keepCookies(jar, page);
  note(`login page: HTTP ${page.status}${page.headers.get("cf-mitigated") ? " (challenge)" : ""}, cookies: ${[...jar.keys()].join(",") || "none"}`);
  if (page.status === 403 || page.status === 429 || page.headers.get("cf-mitigated")) throw new BotError("Chess.com's bot protection blocked the sign-in page. Use “paste cookie” on the site instead.", "blocked");
  const html = await page.text();
  const tok = /name="_token"[^>]*value="([^"]+)"/.exec(html) || /value="([^"]+)"[^>]*name="_token"/.exec(html) || /id="_token"[^>]*value="([^"]+)"/.exec(html);
  note(tok ? "security token: found" : "security token: NOT found" + (/captcha|turnstile|challenge/i.test(html) ? " (page mentions a captcha/challenge)" : ""));
  if (!tok) throw new BotError("Couldn't read chess.com's sign-in page (it may have changed, or asked for a human check). Use “paste cookie” on the site instead.", "no-token");
  // 2. send the form exactly like the “Log In” button
  const form = new URLSearchParams({ _username: email, _password: password, _remember_me: "1", login: "", _target_path: www + "/home", _token: tok[1] });
  let res = await fetch(www + "/login_check", {
    method: "POST", redirect: "manual",
    headers: { ...base, "Content-Type": "application/x-www-form-urlencoded", Origin: www, Referer: www + "/login", Cookie: cookieHeader(jar), Accept: "text/html" },
    body: form.toString(),
  });
  keepCookies(jar, res);
  note(`login form: HTTP ${res.status} -> ${(res.headers.get("Location") || "").replace(/[?#].*$/, "") || "(no redirect)"}, cookies: ${[...jar.keys()].join(",")}`);
  // 3. follow the redirects, collecting cookies (stop if we're sent back to the login page)
  for (let hop = 0; hop < 5 && res.status >= 300 && res.status < 400; hop++) {
    const loc = res.headers.get("Location") || "";
    const url = new URL(loc, www).toString();
    if (/\/login(\b|\?|$)/.test(new URL(url).pathname)) throw new BotError("Incorrect email or password.", "bad-login");
    res = await fetch(url, { headers: { ...base, Cookie: cookieHeader(jar), Accept: "text/html" }, redirect: "manual" });
    keepCookies(jar, res);
    note(`then ${new URL(url).pathname}: HTTP ${res.status}, cookies: ${[...jar.keys()].join(",")}`);
  }
  if (jar.has("CHESSCOM_REMEMBERME") || jar.has("ACCESS_TOKEN")) return cookieHeader(jar);   // signed in
  // not signed in: work out why from where we ended up
  const last = res.status === 200 ? await res.text().catch(() => "") : "";
  const where = res.url ? new URL(res.url).pathname : "";
  note(`not signed in; ended on ${where || "?"} (HTTP ${res.status})`);
  if (res.status === 403 || res.headers.get("cf-mitigated") || /<title>[^<]*(just a moment|attention required)/i.test(last)) throw new BotError("Chess.com asked for a “human check” before signing in. Use “paste cookie” on the site instead.", "challenge");
  if (/two-factor|verification code|enter the code we sent/i.test(last)) throw new BotError("Chess.com asked for a verification code. Use “paste cookie” on the site instead.", "code");
  throw new BotError("Incorrect email or password.", "bad-login");
  return cookieHeader(jar);
}

// ---------- run the review over the same connection the website uses ----------
async function review(url, cookie, message, timeoutMs) {
  const res = await fetch(url, { headers: { Upgrade: "websocket", Origin: WWW_DEFAULT, Cookie: cookie, "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9", "Cache-Control": "no-cache", Pragma: "no-cache" } });
  const ws = res.webSocket;
  note(`review connection: HTTP ${res.status}${ws ? " (open)" : ""}`);
  if (!ws) {
    const body = await res.text().catch(() => "");
    if (res.status === 401 || res.status === 403) throw new BotError("Chess.com refused the review: the session isn't signed in (or has expired).", "unauthorized");
    throw new BotError(`Chess.com didn't open the review connection (HTTP ${res.status}). ${body.slice(0, 120)}`, "no-ws");
  }
  try { ws.binaryType = "arraybuffer"; } catch (e) {}   // new workers hand binary messages over as Blobs unless told otherwise
  ws.accept();
  const frames = [];
  let chain = Promise.resolve();                         // keep messages in order while Blobs are being read
  const toBytes = async (d) => {
    if (typeof d === "string") return new TextEncoder().encode(d);
    if (d instanceof ArrayBuffer) return new Uint8Array(d);
    if (ArrayBuffer.isView(d)) return new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
    if (d && typeof d.arrayBuffer === "function") return new Uint8Array(await d.arrayBuffer());
    return new Uint8Array(0);
  };
  return await new Promise((resolve, reject) => {
    let done = false;
    const finish = (err) => {
      if (done) return; done = true; clearTimeout(timer);
      try { ws.close(1000, "done"); } catch (e) {}
      if (err && !frames.length) reject(err); else resolve(frames);
    };
    const timer = setTimeout(() => finish(new BotError("Chess.com took too long to answer.", "timeout")), timeoutMs);
    ws.addEventListener("message", (ev) => { chain = chain.then(async () => {
      if (done) return;
      const bytes = await toBytes(ev.data);
      frames.push(bytes);
      note(`frame ${frames.length}: ${bytes.length} bytes${bytes.length <= 400 ? " [" + hex(bytes) + "]" : ""}${typeof ev.data === "string" ? " text: " + ev.data.slice(0, 200) : ""}`);
      if (bytes[0] === 0x12 && bytes.length > 64) finish();   // the full review has arrived
    }).catch((e) => note("could not read a message: " + e.message)); });
    ws.addEventListener("close", (ev) => { note(`closed: code ${ev.code}${ev.reason ? " " + ev.reason : ""}`); chain.then(() => finish(new BotError("Chess.com closed the connection without a review.", "closed"))); });
    ws.addEventListener("error", () => chain.then(() => finish(new BotError("The review connection failed.", "ws-error"))));
    ws.send(message); note(`sent the game: ${message.length} bytes`);
  });
}

// ---------- get a game from a chess.com link (follows short links like chess.com/a/xxxx) ----------
const TYPES = /(live|daily|computer)/;
function gameFromUrl(u) {
  const m = /\/(?:analysis\/)?(?:game\/(live|daily|computer)|(live|daily|computer)\/game)\/(\d{5,})/i.exec(u) || /\/game\/(\d{5,})/i.exec(u);
  if (!m) return null;
  return m.length > 2 ? { type: (m[1] || m[2]).toLowerCase(), id: m[3] } : { type: "live", id: m[1] };
}
async function getGame(www, link, cookie) {
  const base = { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" };
  let url = link;
  const u0 = new URL(url);
  if (www !== WWW_DEFAULT && /(^|\.)chess\.com$/i.test(u0.hostname)) url = www + u0.pathname + u0.search;   // test setup only
  if (!/(^|\.)chess\.com$/i.test(u0.hostname) && !(www !== WWW_DEFAULT && url.startsWith(www))) throw new BotError("That isn't a chess.com link.", "bad-link");
  // follow short links / redirects to the real page
  let html = "";
  for (let hop = 0; hop < 6; hop++) {
    const r = await fetch(url, { headers: { ...base, Accept: "text/html", ...(cookie ? { Cookie: cookie } : {}) }, redirect: "manual" });
    note(`link: ${new URL(url).pathname} -> HTTP ${r.status}`);
    if (r.status >= 300 && r.status < 400 && r.headers.get("Location")) { url = new URL(r.headers.get("Location"), url).toString(); continue; }
    if (r.ok) html = await r.text().catch(() => "");
    break;
  }
  const title = (/<title>([^<]{0,80})/i.exec(html) || [])[1] || "";
  note("game page: " + new URL(url).pathname + (new URL(url).search ? "?…" : "") + (html ? ` (${html.length} chars${title ? ', title "' + title.trim() + '"' : ""})` : ""));
  let g = gameFromUrl(url);
  if (!g && html) {
    // the real game link written into the page (canonical / og:url / data) or a game id
    const canon = (/<link[^>]+rel="canonical"[^>]+href="([^"]+)"/i.exec(html) || /<meta[^>]+property="og:url"[^>]+content="([^"]+)"/i.exec(html) || [])[1];
    if (canon) { note("page points to " + new URL(canon, url).pathname); g = gameFromUrl(canon); }
    if (!g) { const m = /\/(?:game\/)?(live|daily|computer)\/(?:game\/)?(\d{5,})/i.exec(html); if (m) g = { type: m[1].toLowerCase(), id: m[2] }; }
    if (!g) { const m = /["']?(?:gameId|game_id)["']?\s*[:=]\s*["']?(\d{5,})/i.exec(html); if (m) g = { type: "live", id: m[1] }; }
    if (!g) { const m = /(?:location(?:\.href)?\s*=|url=)\s*["']?([^"'\s>]+)/i.exec(html); if (m) { note("page redirects to " + m[1].slice(0, 80)); g = gameFromUrl(m[1]); } }
  }
  note(g ? `game: ${g.type} ${g.id}` : "no game number found on the page");
  const tries = g ? [g.type, ...["live", "daily", "computer"].filter((t) => t !== g.type)] : [];
  for (const t of tries) {
    const r = await fetch(`${www}/callback/${t}/game/${g.id}`, { headers: { ...base, Accept: "application/json", ...(cookie ? { Cookie: cookie } : {}) } });
    note(`game data (${t} ${g.id}): HTTP ${r.status}`);
    if (!r.ok) continue;
    const j = await r.json().catch(() => null);
    if (j && j.game && (j.game.moveList || j.game.pgn)) return { url, type: t, id: g.id, game: { moveList: j.game.moveList || "", pgnHeaders: j.game.pgnHeaders || {}, pgn: j.game.pgn || null, moveTimestamps: j.game.moveTimestamps || "", baseTime1: j.game.baseTime1, timeIncrement1: j.game.timeIncrement1 } };
  }
  // last try: a PGN written into the page itself
  const pm = /"pgn"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(html);
  if (pm) { try { return { url, game: { pgn: JSON.parse('"' + pm[1] + '"') } }; } catch (e) {} }
  throw new BotError("Couldn't get that game from chess.com. Copy the game's PGN instead (Share → PGN).", "no-game");
}

const b64 = {
  dec(s) { const bin = atob(s); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; },
  enc(b) { let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s); },
};

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method === "GET") return json({ ok: true, bot: "chess-coach-review-bot", version: 6 });
    if (request.method !== "POST") return json({ ok: false, error: "Use POST." }, 405);
    const www = (env && env.CHESSCOM_WWW) || WWW_DEFAULT;
    const reviewUrl = (env && env.REVIEW_URL) || REVIEW_DEFAULT;
    trace = [];
    let body;
    try { body = await request.json(); } catch (e) { return json({ ok: false, error: "Bad request." }, 400); }
    const { email, password, cookie, message, gameLink } = body || {};
    if (gameLink) {
      try { return json({ ok: true, ...(await getGame(www, String(gameLink), (cookie || "").trim())), trace }); }
      catch (e) { return json({ ok: false, error: e.message || String(e), code: e.code || "error", trace }, e instanceof BotError ? 200 : 500); }
    }
    if (!message) return json({ ok: false, error: "No game was sent." }, 400);
    try {
      let session = (cookie || "").trim();
      if (session) note("using the pasted cookie: " + session.split(";").map((c) => c.split("=")[0].trim()).filter(Boolean).join(","));
      if (!session) {
        if (!email || !password) return json({ ok: false, error: "Type your Chess.com email and password (or paste a cookie).", code: "need-login" }, 400);
        session = await login(www, String(email), String(password));
      }
      const frames = await review(reviewUrl, session, b64.dec(message), 150000);
      return json({ ok: true, frames: frames.map((f) => b64.enc(f)), trace });
    } catch (e) {
      return json({ ok: false, error: e.message || String(e), code: e.code || "error", trace }, e instanceof BotError ? 200 : 500);
    }
  },
};
