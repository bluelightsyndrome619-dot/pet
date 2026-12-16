// MediKataru for pet のサーバー
// - public/ の画面（HTML・CSS・JavaScript）を配る
// - AI のキー（ANTHROPIC_API_KEY）はここだけで使い、ブラウザには渡さない
// - 利用者のアカウント（ログイン）と、ペットの台帳（ペットごとの課金の単位）を受け持つ（lib/accounts.js）
// 外部のフレームワークは使わず、Node.js の標準機能だけで動く
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, timingSafeEqual } from "node:crypto";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC = join(ROOT, "public");

// 手元で動かすときは .env.local / .env を読む（すでに設定済みの値は上書きしない）
for (const name of [".env.local", ".env"]) {
  const file = join(ROOT, name);
  if (!existsSync(file)) continue;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
}

const { summarizeVisit, summarizeHistory, summarizeDaily, aiEnabled, MODEL, SummarizeError } = await import("./lib/ai.js");
const feedback = await import("./lib/feedback.js");
const accounts = await import("./lib/accounts.js");
const { AccountError } = accounts;

const PORT = Number(process.env.PORT || 3000);
const MAX_BODY = 1024 * 1024; // 1MB。写真はサーバーに送らないので、文字だけなら十分

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  // カメラは自分のページだけで使う
  "Permissions-Policy": "camera=(self), microphone=(self), geolocation=()",
  "Content-Security-Policy": [
    "default-src 'self'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "style-src 'self' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "script-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
  ].join("; "),
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

const json = (res, status, data, headers = {}) =>
  send(res, status, JSON.stringify(data), { "Content-Type": TYPES[".json"], "Cache-Control": "no-store", ...headers });

// ---------- ログインのしるし（Cookie） ----------
// 合い札は JavaScript から読めない Cookie（HttpOnly）に入れる。サーバーには合い札のハッシュだけを保存する
const COOKIE = "mkp_session";
function readCookie(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return "";
}
const isHttps = (req) => req.headers["x-forwarded-proto"] === "https" || Boolean(req.socket.encrypted);
function sessionCookie(req, token, maxAge = accounts.SESSION_MAX_AGE) {
  return [`${COOKIE}=${token ? encodeURIComponent(token) : ""}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${token ? maxAge : 0}`, ...(isHttps(req) ? ["Secure"] : [])].join("; ");
}

// ほかのサイトから送られた書きこみを断る（Cookie は SameSite=Lax だが、念のため送り元も確かめる）
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

const clientIp = (req) => req.headers["x-forwarded-for"]?.split(",")[0].trim() || req.socket.remoteAddress || "?";

// ログインの失敗が続いたら、しばらく受け付けない（IPごと・メールアドレスごと）
const loginFails = new Map();
function tooManyFails(keys) {
  const now = Date.now();
  return keys.some((k) => (loginFails.get(k) || []).filter((t) => now - t < 15 * 60_000).length >= 10);
}
function addFail(keys) {
  const now = Date.now();
  for (const k of keys) loginFails.set(k, [...(loginFails.get(k) || []).filter((t) => now - t < 15 * 60_000), now]);
  if (loginFails.size > 10000) loginFails.clear();
}
// 登録は IP ごとに1時間20件まで（いたずらの大量登録を防ぐ）
const signups = new Map();
function signupLimited(req) {
  const ip = clientIp(req);
  const now = Date.now();
  const list = (signups.get(ip) || []).filter((t) => now - t < 3600_000);
  list.push(now);
  signups.set(ip, list);
  if (signups.size > 5000) signups.clear();
  return list.length > 20;
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new SummarizeError("送られた内容が大きすぎます。説明を分けて記録してください。");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new SummarizeError("送られた内容を読み取れませんでした。");
  }
}

// 同じ人が短時間に何度も押してもAIの費用が膨らまないよう、アカウントごと・IPごとに1分あたりの回数を制限する
const hits = new Map();
function rateLimited(keys) {
  const now = Date.now();
  let over = false;
  for (const key of keys) {
    const list = (hits.get(key) || []).filter((t) => now - t < 60_000);
    list.push(now);
    hits.set(key, list);
    if (list.length > 10) over = true;
  }
  if (hits.size > 5000) hits.clear();
  return over;
}

// ---------- 管理者（医師）用 ----------
// 合言葉は Render の環境変数 ADMIN_PASSWORD。画面から X-Admin-Key で送られてくる
const adminFails = new Map();
const sha = (v) => createHash("sha256").update(String(v)).digest();
function adminCheck(req) {
  const secret = process.env.ADMIN_PASSWORD?.trim();
  if (!secret) return { status: 503, error: "管理者の合言葉（ADMIN_PASSWORD）が設定されていません。" };
  const ip = clientIp(req);
  const now = Date.now();
  const fails = (adminFails.get(ip) || []).filter((t) => now - t < 10 * 60_000);
  if (fails.length >= 10) return { status: 429, error: "合言葉の入力に何度も失敗しました。10分ほど待ってください。" };
  const given = String(req.headers["x-admin-key"] || "");
  if (given && timingSafeEqual(sha(given), sha(secret))) return null;
  fails.push(now);
  adminFails.set(ip, fails);
  if (adminFails.size > 5000) adminFails.clear();
  return { status: 401, error: "合言葉がちがいます。" };
}

async function handleAdmin(req, res, path, url) {
  const denied = adminCheck(req);
  if (denied) return json(res, denied.status, { error: denied.error });
  try {
    if (req.method === "GET" && path === "/api/admin/stats") return json(res, 200, { ...(await feedback.flagStats()), model: aiEnabled() ? MODEL : "demo" });
    if (req.method === "GET" && path === "/api/admin/usage") return json(res, 200, { usage: await feedback.usageSummary(), model: aiEnabled() ? MODEL : "demo" });
    if (req.method === "GET" && path === "/api/admin/flags") {
      const status = ["open", "fixed", "approved", "dismissed"].includes(url.searchParams.get("status")) ? url.searchParams.get("status") : "open";
      return json(res, 200, { flags: await feedback.listFlags(status) });
    }
    if (req.method === "GET" && path === "/api/admin/glossary") return json(res, 200, { glossary: await feedback.listGlossary() });
    // 利用者のダッシュボード
    if (req.method === "GET" && path === "/api/admin/users/stats") return json(res, 200, await accounts.userStats());
    if (req.method === "GET" && path === "/api/admin/users") {
      const q = url.searchParams;
      return json(res, 200, await accounts.listUsers({ q: q.get("q") || "", prefecture: q.get("prefecture") || "", offset: q.get("offset"), limit: q.get("limit") }));
    }
    if (req.method === "GET" && path === "/api/admin/users/detail") return json(res, 200, await accounts.userDetail(url.searchParams.get("id") || ""));
    if (req.method === "GET" && path === "/api/admin/users.csv") {
      return send(res, 200, await accounts.usersCsv(), {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="medikataru-pet-users.csv"`,
        "Cache-Control": "no-store",
      });
    }
    if (req.method !== "POST") return json(res, 405, { error: "使えない呼び出し方です。" });
    if (!sameOrigin(req)) return json(res, 403, { error: "このページからは送れません。" });
    const body = await readJson(req);
    if (path === "/api/admin/flags/resolve") {
      const action = body.action === "dismiss" ? "dismiss" : "register";
      return json(res, 200, await feedback.resolveFlag(String(body.id || ""), { action, term: body.term, plain: body.plain, note: body.note }));
    }
    if (path === "/api/admin/glossary") {
      await feedback.upsertGlossary(body);
      return json(res, 200, { ok: true });
    }
    if (path === "/api/admin/glossary/active") {
      await feedback.setGlossaryActive(String(body.id || ""), Boolean(body.active));
      return json(res, 200, { ok: true });
    }
    if (path === "/api/admin/users/status") {
      await accounts.setUserStatus(String(body.id || ""), String(body.status || ""));
      return json(res, 200, { ok: true });
    }
    if (path === "/api/admin/users/temp-password") return json(res, 200, { password: await accounts.issueTempPassword(String(body.id || "")) });
    if (path === "/api/admin/users/delete") {
      await accounts.adminDeleteUser(String(body.id || ""));
      return json(res, 200, { ok: true });
    }
    if (path === "/api/admin/pets/plan") {
      await accounts.setPetPlan(String(body.id || ""), String(body.plan || ""));
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: "見つかりません。" });
  } catch (error) {
    if (error instanceof AccountError) return json(res, error.status, { error: error.message, code: error.code });
    if (error instanceof SummarizeError || /入れてください|見つかりません/.test(error.message)) return json(res, 400, { error: error.message });
    console.error("[admin]", error);
    return json(res, 500, { error: "データベースにつながりませんでした。TURSO_DATABASE_URL と TURSO_AUTH_TOKEN を確認してください。" });
  }
}

// ---------- アカウント（登録・ログイン・プロフィール） ----------
async function handleAuth(req, res, path, user, token) {
  if (req.method === "GET" && path === "/api/auth/me") {
    if (!user) return json(res, 401, { error: "ログインしてください。", code: "login_required" });
    return json(res, 200, { user: accounts.publicUser(user), ...(await accounts.petSummary(String(user.id))) });
  }
  if (req.method !== "POST") return json(res, 405, { error: "使えない呼び出し方です。" });
  const body = await readJson(req);

  if (path === "/api/auth/register") {
    if (signupLimited(req)) return json(res, 429, { error: "登録が続いています。しばらく待ってから、もう一度お試しください。" });
    const r = await accounts.register(body);
    return json(res, 200, { user: accounts.publicUser(r.user), ...(await accounts.petSummary(String(r.user.id))) }, { "Set-Cookie": sessionCookie(req, r.token) });
  }
  if (path === "/api/auth/login") {
    const keys = [`ip:${clientIp(req)}`, `mail:${accounts.normalizeEmail(body.email)}`];
    if (tooManyFails(keys)) return json(res, 429, { error: "ログインに何度も失敗しました。15分ほど待ってから、もう一度お試しください。" });
    try {
      const r = await accounts.login(body);
      return json(res, 200, { user: accounts.publicUser(r.user), ...(await accounts.petSummary(String(r.user.id))) }, { "Set-Cookie": sessionCookie(req, r.token) });
    } catch (e) {
      if (e instanceof AccountError && e.code === "bad_login") addFail(keys);
      throw e;
    }
  }
  if (path === "/api/auth/logout") {
    await accounts.logout(token);
    return json(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, "") });
  }
  if (!user) return json(res, 401, { error: "ログインしてください。", code: "login_required" });
  if (path === "/api/auth/profile") return json(res, 200, { user: accounts.publicUser(await accounts.updateProfile(String(user.id), body)) });
  if (path === "/api/auth/password") {
    await accounts.changePassword(user, { current: body.current, next: body.next }, token);
    return json(res, 200, { ok: true });
  }
  if (path === "/api/auth/delete") {
    await accounts.deleteAccount(user, body.password);
    return json(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, "") });
  }
  return json(res, 404, { error: "見つかりません。" });
}

// ---------- ペットの台帳（課金の単位） ----------
async function handlePets(req, res, path, user) {
  const uid = String(user.id);
  if (req.method === "GET" && path === "/api/pets") return json(res, 200, await accounts.petSummary(uid));
  if (req.method === "POST" && path === "/api/pets") {
    const body = await readJson(req);
    const r = await accounts.upsertPet(uid, { localId: body.localId, name: body.name, species: body.species });
    return json(res, 200, { ...r, ...(await accounts.petSummary(uid)) });
  }
  const m = /^\/api\/pets\/([A-Za-z0-9_-]{4,64})$/.exec(path);
  if (req.method === "DELETE" && m) {
    await accounts.archivePet(uid, m[1]);
    return json(res, 200, await accounts.petSummary(uid));
  }
  return json(res, 404, { error: "見つかりません。" });
}

const AI_PATHS = ["/api/visit-summary", "/api/history-summary", "/api/daily-summary"];

async function handleApi(req, res, path, url) {
  if (path === "/api/health") return json(res, 200, { ok: true });
  // モデル名は管理者だけに見せるため、ここでは返さない
  if (path === "/api/status") return json(res, 200, { ai: aiEnabled() });
  if (path.startsWith("/api/admin/")) return handleAdmin(req, res, path, url);
  if (req.method !== "GET" && !sameOrigin(req)) return json(res, 403, { error: "このページからは送れません。" });

  try {
    const token = readCookie(req, COOKIE);
    const user = token ? await accounts.sessionUser(token) : null;
    if (path.startsWith("/api/auth/")) return await handleAuth(req, res, path, user, token);
    if (!user) return json(res, 401, { error: "ログインが切れました。もう一度ログインしてください。", code: "login_required" }, token ? { "Set-Cookie": sessionCookie(req, "") } : {});
    if (path === "/api/pets" || path.startsWith("/api/pets/")) return await handlePets(req, res, path, user);

    if (req.method !== "POST") return json(res, 405, { error: "使えない呼び出し方です。" });
    if (!AI_PATHS.includes(path)) return json(res, 404, { error: "見つかりません。" });
    if (rateLimited([`user:${user.id}`, `ip:${clientIp(req)}`])) return json(res, 429, { error: "続けて何度も押されました。1分ほど待ってから、もう一度お試しください。" });

    const body = await readJson(req);
    // ペットごとの課金にそなえ、アカウントに登録された（使える）ペットのまとめだけを受け付ける
    const access = await accounts.petAccess(String(user.id), body.pet?.id);
    if (!access.ok) return json(res, access.status, { error: access.error, code: access.code });

    if (path === "/api/visit-summary") {
      const transcript = String(body.transcript || "").trim();
      if (transcript.length < 20) return json(res, 400, { error: "説明の内容を20文字以上入れてください。" });
      if (body.consent !== true) return json(res, 400, { error: "獣医師・スタッフの了承の確認が必要です。" });
      return json(res, 200, await summarizeVisit({ ...body, transcript }));
    }
    if (path === "/api/daily-summary") {
      if (!Array.isArray(body.days) || body.days.length === 0) return json(res, 400, { error: "まとめる日々の記録がありません。" });
      return json(res, 200, await summarizeDaily(body));
    }
    if (!Array.isArray(body.visits) || body.visits.length === 0) {
      return json(res, 400, { error: "まとめる受診の記録がありません。" });
    }
    return json(res, 200, await summarizeHistory(body));
  } catch (error) {
    if (error instanceof AccountError) return json(res, error.status, { error: error.message, code: error.code });
    if (error instanceof SummarizeError) return json(res, 400, { error: error.message });
    console.error(error);
    return json(res, 500, { error: "うまくいきませんでした。少し待ってから、もう一度お試しください。" });
  }
}

async function serveStatic(res, path) {
  const rel = normalize(decodeURIComponent(path)).replace(/^([/\\])+/, "");
  let file = join(PUBLIC, rel || "index.html");
  if (!file.startsWith(PUBLIC + sep) && file !== PUBLIC) return send(res, 403, "Forbidden");
  try {
    const s = await stat(file);
    if (s.isDirectory()) file = join(file, "index.html");
  } catch {
    file = join(PUBLIC, "index.html"); // 画面の切り替えは # で行うので、ほかは最初の画面を返す
  }
  try {
    const body = await readFile(file);
    const type = TYPES[extname(file)] || "application/octet-stream";
    // 更新がすぐ届くよう、毎回新しいかを確かめてもらう
    send(res, 200, body, { "Content-Type": type, "Cache-Control": "no-cache" });
  } catch {
    send(res, 404, "Not Found");
  }
}

createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  const path = url.pathname;
  if (path.startsWith("/api/")) return handleApi(req, res, path, url);
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Method Not Allowed");
  return serveStatic(res, path);
}).listen(PORT, () => {
  console.log(`MediKataru for pet: http://localhost:${PORT}  (AI: ${aiEnabled() ? MODEL : "お試し表示"})`);
});
