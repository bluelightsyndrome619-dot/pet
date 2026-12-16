// 利用者のアカウントと、ペットの台帳（ペットごとの課金の単位）
//
// 保存するもの（lib/db.js のデータベース）
// - users: メールアドレス・パスワードの「ハッシュ」（元のパスワードは保存しない）・性別・生年（西暦の年だけ）・居住都道府県
// - sessions: ログイン中のしるし（ブラウザの Cookie に入れる合い札の「ハッシュ」だけを保存）
// - pets: アカウントに登録したペット（名前・種類・課金の状態）。課金はこの1行が1単位
//
// 保存しないもの
// - 受診の説明・まとめ・日々の記録・写真は、これまでどおり端末の中（IndexedDB）だけ
// - AI の利用量（ai_usage）と AI の報告（review_flags）は、利用者と結びつけない
//
// ペットごとの課金の考え方
// - FREE_PETS_PER_ACCOUNT（環境変数）で、1アカウントで無料で使えるペットの数を決める。未設定なら無制限（課金を始める前）
// - 無料の数を超えるペットは、plan = 'paid' かつ支払いが有効（billing_status = active / comped、または paid_until まで）のときだけ使える
// - 決済サービス（Stripe など）をつなぐときは、users.billing_customer_id と pets.billing_subscription_id・
//   billing_status・paid_until を、決済サービスからの通知（Webhook）で書きかえる

import { randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual, createHash } from "node:crypto";
import { promisify } from "node:util";
import { addSchema, db } from "./db.js";

const scrypt = promisify(scryptCb);

addSchema([
  `CREATE TABLE IF NOT EXISTS users (
     id                  TEXT PRIMARY KEY,
     email               TEXT NOT NULL UNIQUE,      -- 小文字にそろえて保存
     password_hash       TEXT NOT NULL,             -- scrypt$N$r$p$salt$hash
     gender              TEXT NOT NULL,
     birth_date          TEXT NOT NULL,             -- 生年 YYYY（年だけ。月日は持たない）
     prefecture          TEXT NOT NULL,
     status              TEXT NOT NULL DEFAULT 'active',  -- active / suspended（管理者が止めた）
     billing_customer_id TEXT,                      -- 決済サービスの顧客ID（課金を始めたら使う）
     agreed_at           TEXT NOT NULL,             -- 個人情報の扱いに同意した日時
     created_at          TEXT NOT NULL DEFAULT (datetime('now')),
     updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
     last_login_at       TEXT,
     last_seen_at        TEXT,
     login_count         INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS users_created ON users(created_at)`,
  `CREATE TABLE IF NOT EXISTS sessions (
     token_hash   TEXT PRIMARY KEY,
     user_id      TEXT NOT NULL,
     created_at   TEXT NOT NULL DEFAULT (datetime('now')),
     last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
     expires_at   TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id)`,
  `CREATE TABLE IF NOT EXISTS pets (
     id                      TEXT PRIMARY KEY,
     user_id                 TEXT NOT NULL,
     local_id                TEXT NOT NULL,          -- 端末の中のペットのID（バックアップでも同じ）
     name                    TEXT NOT NULL DEFAULT '',
     species                 TEXT NOT NULL DEFAULT '',
     status                  TEXT NOT NULL DEFAULT 'active',  -- active / archived（アカウントから外した）
     plan                    TEXT NOT NULL DEFAULT 'free',    -- free / paid
     billing_status          TEXT NOT NULL DEFAULT 'none',    -- none / active / past_due / canceled / comped（管理者が無料で付与）
     billing_subscription_id TEXT,                    -- 決済サービスの定期購入ID（課金を始めたら使う）
     paid_until              TEXT,                    -- この日時までは有料として使える
     created_at              TEXT NOT NULL DEFAULT (datetime('now')),
     updated_at              TEXT NOT NULL DEFAULT (datetime('now')),
     archived_at             TEXT,
     UNIQUE (user_id, local_id)
   )`,
  `CREATE INDEX IF NOT EXISTS pets_user ON pets(user_id, status)`,
  // 以前は生年月日（YYYY-MM-DD）を保存していた。月日は消して、年だけを残す（何度流しても同じ結果）
  `UPDATE users SET birth_date = substr(birth_date, 1, 4) WHERE length(birth_date) > 4`,
]);

export class AccountError extends Error {
  constructor(message, status = 400, code = "") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ---------- 入力の決まり（画面の public/js/account.js と同じ） ----------
export const GENDERS = ["女性", "男性", "その他", "回答しない"];
export const PREFECTURES = [
  "北海道", "青森県", "岩手県", "宮城県", "秋田県", "山形県", "福島県",
  "茨城県", "栃木県", "群馬県", "埼玉県", "千葉県", "東京都", "神奈川県",
  "新潟県", "富山県", "石川県", "福井県", "山梨県", "長野県", "岐阜県", "静岡県", "愛知県",
  "三重県", "滋賀県", "京都府", "大阪府", "兵庫県", "奈良県", "和歌山県",
  "鳥取県", "島根県", "岡山県", "広島県", "山口県",
  "徳島県", "香川県", "愛媛県", "高知県",
  "福岡県", "佐賀県", "長崎県", "熊本県", "大分県", "宮崎県", "鹿児島県", "沖縄県",
  "海外",
];
export const SPECIES = ["犬", "猫", "うさぎ", "鳥", "小動物", "その他"];
const MAX_PETS = 30; // 1アカウントあたりの上限（いたずら防止）
const SESSION_DAYS = 90;

const clip = (v, n) => String(v ?? "").slice(0, n);
export const normalizeEmail = (v) => String(v ?? "").trim().toLowerCase();

/** 日本の今日（YYYY-MM-DD） */
const jstToday = () => new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);

const MIN_BIRTH_YEAR = 1900;
const thisYear = () => Number(jstToday().slice(0, 4));

/** 生年（YYYY）から「今年なる年齢」。誕生日の前後で1歳ずれることがある */
export function ageOf(birthYear, year = thisYear()) {
  const m = /^(\d{4})/.exec(String(birthYear ?? ""));
  return m ? year - Number(m[1]) : null;
}

function validEmail(email) {
  if (!email || email.length > 254) throw new AccountError("メールアドレスを入れてください。");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AccountError("メールアドレスの形がちがうようです。");
  return email;
}

function validPassword(pw) {
  const p = String(pw ?? "");
  if (p.length < 8) throw new AccountError("パスワードは8文字以上にしてください。");
  if (p.length > 128) throw new AccountError("パスワードは128文字までにしてください。");
  return p;
}

export function validProfile({ gender, birthYear, birthDate, prefecture }) {
  if (!GENDERS.includes(gender)) throw new AccountError("性別を選んでください。");
  // 古い画面（生年月日を送ってくる）からでも、年だけを受け取る
  const raw = String(birthYear ?? "").trim() || String(birthDate ?? "").slice(0, 4);
  if (!/^\d{4}$/.test(raw)) throw new AccountError("生まれた年を選んでください。");
  const y = Number(raw);
  if (y < MIN_BIRTH_YEAR || y > thisYear()) throw new AccountError("生まれた年をもう一度確かめてください。");
  if (!PREFECTURES.includes(prefecture)) throw new AccountError("お住まいの都道府県を選んでください。");
  return { gender, birthYear: y, prefecture };
}

// ---------- パスワード（scrypt でハッシュにして保存） ----------
const SCRYPT = { N: 16384, r: 8, p: 1, len: 64 };

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, SCRYPT.len, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), hash.toString("base64")].join("$");
}

export async function verifyPassword(password, stored) {
  const [alg, N, r, p, salt, hash] = String(stored || "").split("$");
  if (alg !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  const got = await scrypt(String(password ?? ""), Buffer.from(salt, "base64"), expected.length, { N: Number(N), r: Number(r), p: Number(p) });
  return got.length === expected.length && timingSafeEqual(got, expected);
}

// メールアドレスが無いときも同じくらい時間をかけ、「登録があるか」を時間で見分けられないようにする
let dummyHash = null;
const getDummyHash = async () => (dummyHash ||= await hashPassword(randomBytes(12).toString("hex")));

// ---------- ログインのしるし（セッション） ----------
const tokenHash = (token) => createHash("sha256").update(String(token)).digest("hex");

async function createSession(userId) {
  const token = randomBytes(32).toString("base64url");
  const c = await db();
  await c.execute({
    sql: `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now', ?))`,
    args: [tokenHash(token), userId, `+${SESSION_DAYS} days`],
  });
  return token;
}
export const SESSION_MAX_AGE = SESSION_DAYS * 86400;

export function publicUser(u) {
  return {
    id: String(u.id),
    email: String(u.email),
    gender: String(u.gender),
    birthYear: Number(String(u.birth_date).slice(0, 4)) || null,
    prefecture: String(u.prefecture),
    createdAt: String(u.created_at),
  };
}

/** Cookie の合い札から、ログイン中の利用者を探す。使っている間は期限をのばす */
export async function sessionUser(token) {
  if (!token || token.length > 100) return null;
  const c = await db();
  const h = tokenHash(token);
  const r = await c.execute({
    sql: `SELECT u.*, s.last_seen_at AS s_seen,
                 (s.last_seen_at < datetime('now', '-1 hour')) AS stale
            FROM sessions s JOIN users u ON u.id = s.user_id
           WHERE s.token_hash = ? AND s.expires_at > datetime('now')`,
    args: [h],
  });
  const u = r.rows[0];
  if (!u) return null;
  if (u.status !== "active") return null;
  if (Number(u.stale)) {
    // 1時間に1回だけ書きこむ（毎回だと遅くなるため）
    await c.batch(
      [
        { sql: `UPDATE sessions SET last_seen_at = datetime('now'), expires_at = datetime('now', ?) WHERE token_hash = ?`, args: [`+${SESSION_DAYS} days`, h] },
        { sql: `UPDATE users SET last_seen_at = datetime('now') WHERE id = ?`, args: [u.id] },
      ],
      "write",
    );
  }
  return u;
}

export async function logout(token) {
  if (!token) return;
  const c = await db();
  await c.execute({ sql: `DELETE FROM sessions WHERE token_hash = ?`, args: [tokenHash(token)] });
}

// ---------- 登録・ログイン ----------
export async function register(body) {
  const email = validEmail(normalizeEmail(body.email));
  const password = validPassword(body.password);
  const profile = validProfile(body);
  if (body.agreed !== true) throw new AccountError("個人情報の取り扱いへの同意が必要です。");
  const c = await db();
  const exists = await c.execute({ sql: `SELECT 1 FROM users WHERE email = ?`, args: [email] });
  if (exists.rows.length) throw new AccountError("このメールアドレスは、すでに登録されています。ログインしてください。", 409, "exists");
  const id = randomUUID();
  try {
    await c.execute({
      sql: `INSERT INTO users (id, email, password_hash, gender, birth_date, prefecture, agreed_at, last_login_at, last_seen_at, login_count)
            VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), datetime('now'), 1)`,
      args: [id, email, await hashPassword(password), profile.gender, String(profile.birthYear), profile.prefecture],
    });
  } catch (e) {
    if (/UNIQUE/i.test(e.message)) throw new AccountError("このメールアドレスは、すでに登録されています。ログインしてください。", 409, "exists");
    throw e;
  }
  const user = (await c.execute({ sql: `SELECT * FROM users WHERE id = ?`, args: [id] })).rows[0];
  return { user, token: await createSession(id) };
}

export async function login({ email, password }) {
  const e = normalizeEmail(email);
  const c = await db();
  const u = e ? (await c.execute({ sql: `SELECT * FROM users WHERE email = ?`, args: [e] })).rows[0] : null;
  const ok = await verifyPassword(password, u ? u.password_hash : await getDummyHash());
  if (!u || !ok) throw new AccountError("メールアドレスかパスワードがちがいます。", 401, "bad_login");
  if (u.status !== "active") throw new AccountError("このアカウントは今は使えません。運営者にお問い合わせください。", 403, "suspended");
  await c.execute({
    sql: `UPDATE users SET last_login_at = datetime('now'), last_seen_at = datetime('now'), login_count = login_count + 1 WHERE id = ?`,
    args: [u.id],
  });
  return { user: u, token: await createSession(u.id) };
}

export async function updateProfile(userId, body) {
  const p = validProfile(body);
  const c = await db();
  await c.execute({
    sql: `UPDATE users SET gender = ?, birth_date = ?, prefecture = ?, updated_at = datetime('now') WHERE id = ?`,
    args: [p.gender, String(p.birthYear), p.prefecture, userId],
  });
  return (await c.execute({ sql: `SELECT * FROM users WHERE id = ?`, args: [userId] })).rows[0];
}

/** パスワードを変えたら、ほかの端末のログインは切る（今の端末は続ける） */
export async function changePassword(user, { current, next }, keepToken) {
  if (!(await verifyPassword(current, user.password_hash))) throw new AccountError("今のパスワードがちがいます。", 400, "bad_password");
  const pw = validPassword(next);
  const c = await db();
  await c.batch(
    [
      { sql: `UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?`, args: [await hashPassword(pw), user.id] },
      { sql: `DELETE FROM sessions WHERE user_id = ? AND token_hash != ?`, args: [user.id, tokenHash(keepToken || "")] },
    ],
    "write",
  );
}

export async function deleteAccount(user, password) {
  if (!(await verifyPassword(password, user.password_hash))) throw new AccountError("パスワードがちがいます。", 400, "bad_password");
  await removeUser(user.id);
}

async function removeUser(id) {
  const c = await db();
  await c.batch(
    [
      { sql: `DELETE FROM sessions WHERE user_id = ?`, args: [id] },
      { sql: `DELETE FROM pets WHERE user_id = ?`, args: [id] },
      { sql: `DELETE FROM users WHERE id = ?`, args: [id] },
    ],
    "write",
  );
}

// ---------- ペットの台帳（課金の単位） ----------
/** 無料で使えるペットの数。null は無制限（課金を始める前） */
export function freePetLimit() {
  const raw = process.env.FREE_PETS_PER_ACCOUNT?.trim();
  if (!raw) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/** 有料として使える状態か（支払い中・管理者が付与・期限内） */
const SQL_PAID = `(plan = 'paid' AND (billing_status IN ('active', 'comped') OR (paid_until IS NOT NULL AND paid_until > datetime('now'))))`;

function publicPet(p, usable) {
  return {
    id: String(p.id),
    localId: String(p.local_id),
    name: String(p.name),
    species: String(p.species),
    status: String(p.status),
    plan: String(p.plan),
    billingStatus: String(p.billing_status),
    paidUntil: p.paid_until ? String(p.paid_until) : null,
    paid: Boolean(Number(p.paid)),
    usable,
    createdAt: String(p.created_at),
  };
}

/** 有効なペットそれぞれについて「今使えるか」を決める（無料の枠は、先に登録した順にあてる） */
async function activePets(userId) {
  const c = await db();
  const r = await c.execute({
    sql: `SELECT *, ${SQL_PAID} AS paid FROM pets WHERE user_id = ? AND status = 'active' ORDER BY created_at, id`,
    args: [userId],
  });
  const limit = freePetLimit();
  let freeUsed = 0;
  return r.rows.map((p) => {
    if (Number(p.paid)) return publicPet(p, true);
    freeUsed += 1;
    return publicPet(p, limit === null || freeUsed <= limit);
  });
}

export async function petSummary(userId) {
  const pets = await activePets(userId);
  const limit = freePetLimit();
  const freeCount = pets.filter((p) => !p.paid).length;
  return {
    pets,
    plan: {
      freeLimit: limit, // null は無制限
      freeUsed: freeCount,
      paidCount: pets.filter((p) => p.paid).length,
      canAddFree: limit === null || freeCount < limit,
      billingReady: false, // 決済をつないだら true にする
    },
  };
}

function validLocalId(v) {
  const id = String(v ?? "");
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(id)) throw new AccountError("ペットのIDがちがいます。");
  return id;
}

/** ペットをアカウントに登録する（同じペットなら名前・種類を更新）。無料の枠を超えるときは 402 */
export async function upsertPet(userId, { localId, name, species }) {
  const lid = validLocalId(localId);
  const n = clip(String(name ?? "").trim(), 40) || "なまえ未設定";
  const sp = SPECIES.includes(species) ? species : "その他";
  const c = await db();
  const found = (await c.execute({ sql: `SELECT *, ${SQL_PAID} AS paid FROM pets WHERE user_id = ? AND local_id = ?`, args: [userId, lid] })).rows[0];
  if (found && found.status === "active") {
    await c.execute({ sql: `UPDATE pets SET name = ?, species = ?, updated_at = datetime('now') WHERE id = ?`, args: [n, sp, found.id] });
    return { created: false };
  }
  // 新しく登録する（または外したペットをもどす）ときは、数の決まりを確かめる
  const current = await activePets(userId);
  if (current.length >= MAX_PETS) throw new AccountError(`1つのアカウントに登録できるのは${MAX_PETS}匹までです。`, 400, "max_pets");
  const limit = freePetLimit();
  const willBePaid = found && Number(found.paid);
  if (!willBePaid && limit !== null && current.filter((p) => !p.paid).length >= limit) {
    throw new AccountError(
      limit === 0 ? "ペットの登録には有料プランが必要です。" : `無料で登録できるのは${limit}匹までです。${limit + 1}匹目からは有料プラン（準備中）になります。`,
      402,
      "pet_limit",
    );
  }
  if (found) {
    await c.execute({
      sql: `UPDATE pets SET status = 'active', archived_at = NULL, name = ?, species = ?, created_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
      args: [n, sp, found.id],
    });
  } else {
    await c.execute({ sql: `INSERT INTO pets (id, user_id, local_id, name, species) VALUES (?, ?, ?, ?, ?)`, args: [randomUUID(), userId, lid, n, sp] });
  }
  return { created: true };
}

/** アカウントから外す（課金の数に入らなくなる）。課金の記録を残すため、行は消さない */
export async function archivePet(userId, localId) {
  const c = await db();
  await c.execute({
    sql: `UPDATE pets SET status = 'archived', archived_at = datetime('now'), updated_at = datetime('now') WHERE user_id = ? AND local_id = ? AND status = 'active'`,
    args: [userId, validLocalId(localId)],
  });
}

/** AI でまとめるときに、このペットが使える状態かを確かめる */
export async function petAccess(userId, localId) {
  let lid;
  try {
    lid = validLocalId(localId);
  } catch {
    return { ok: false, status: 400, code: "pet_required", error: "ペットの情報がありません。画面を開き直してください。" };
  }
  const pet = (await activePets(userId)).find((p) => p.localId === lid);
  if (!pet) return { ok: false, status: 403, code: "pet_not_registered", error: "このペットがアカウントに登録されていません。電波のよいところで開き直してください。" };
  if (!pet.usable) return { ok: false, status: 402, code: "pet_locked", error: "このペットは無料の枠を超えています。有料プラン（準備中）でまとめられるようになります。" };
  return { ok: true, pet };
}

// ---------- 管理者用 ----------
// 年代は5歳刻み（19歳以下・20〜24歳 … 75〜79歳・80歳以上）
const AGE_MIN = 20;
const AGE_MAX = 80;
const ageBand = (age) => {
  if (age === null || age < 0) return "不明";
  if (age < AGE_MIN) return `${AGE_MIN - 1}歳以下`;
  if (age >= AGE_MAX) return `${AGE_MAX}歳以上`;
  const from = Math.floor(age / 5) * 5;
  return `${from}〜${from + 4}歳`;
};
export const AGE_BANDS = [
  `${AGE_MIN - 1}歳以下`,
  ...Array.from({ length: (AGE_MAX - AGE_MIN) / 5 }, (_, i) => `${AGE_MIN + i * 5}〜${AGE_MIN + i * 5 + 4}歳`),
  `${AGE_MAX}歳以上`,
];

const countMap = (rows, key) => Object.fromEntries(rows.map((r) => [String(r[key] ?? "不明"), Number(r.n)]));

/** ダッシュボードの数字 */
export async function userStats() {
  const c = await db();
  const [totals, gender, pref, births, months, pets, species, perUser, monthsPets] = await c.batch(
    [
      `SELECT COUNT(*) AS users,
              SUM(status = 'suspended') AS suspended,
              SUM(strftime('%Y-%m', created_at, '+9 hours') = strftime('%Y-%m', 'now', '+9 hours')) AS new_this_month,
              SUM(created_at >= datetime('now', '-7 days')) AS new_7d,
              SUM(last_seen_at >= datetime('now', '-30 days')) AS active_30d,
              SUM(last_seen_at >= datetime('now', '-7 days')) AS active_7d
         FROM users`,
      `SELECT gender, COUNT(*) AS n FROM users GROUP BY gender`,
      `SELECT prefecture, COUNT(*) AS n FROM users GROUP BY prefecture ORDER BY n DESC`,
      `SELECT birth_date FROM users`,
      `SELECT strftime('%Y-%m', created_at, '+9 hours') AS month, COUNT(*) AS n FROM users
        WHERE created_at >= datetime('now', '-12 months') GROUP BY month ORDER BY month`,
      `SELECT SUM(status = 'active') AS active, SUM(status = 'archived') AS archived,
              SUM(status = 'active' AND ${SQL_PAID}) AS paid
         FROM pets`,
      `SELECT species, COUNT(*) AS n FROM pets WHERE status = 'active' GROUP BY species ORDER BY n DESC`,
      `SELECT n AS pets, COUNT(*) AS n FROM (
          SELECT u.id, COUNT(p.id) AS n FROM users u
            LEFT JOIN pets p ON p.user_id = u.id AND p.status = 'active'
           GROUP BY u.id) GROUP BY n ORDER BY n`,
      `SELECT strftime('%Y-%m', created_at, '+9 hours') AS month, COUNT(*) AS n FROM pets
        WHERE created_at >= datetime('now', '-12 months') GROUP BY month ORDER BY month`,
    ],
    "read",
  );
  const t = totals.rows[0];
  const ages = Object.fromEntries([...AGE_BANDS, "不明"].map((b) => [b, 0]));
  const year = thisYear();
  for (const r of births.rows) ages[ageBand(ageOf(r.birth_date, year))] += 1;
  if (!ages["不明"]) delete ages["不明"];

  const limit = freePetLimit();
  const perUserRows = perUser.rows.map((r) => ({ pets: Number(r.pets), users: Number(r.n) }));
  // 課金の目安：無料の枠を超えているペットの数（枠が無制限なら「2匹目以降」を参考に出す）
  const over = (k) => perUserRows.reduce((s, r) => s + Math.max(0, r.pets - k) * r.users, 0);
  const p = pets.rows[0];
  return {
    users: {
      total: Number(t.users) || 0,
      suspended: Number(t.suspended) || 0,
      newThisMonth: Number(t.new_this_month) || 0,
      new7d: Number(t.new_7d) || 0,
      active30d: Number(t.active_30d) || 0,
      active7d: Number(t.active_7d) || 0,
    },
    gender: Object.fromEntries(GENDERS.map((g) => [g, countMap(gender.rows, "gender")[g] || 0])),
    ages,
    prefectures: countMap(pref.rows, "prefecture"),
    signups: months.rows.map((r) => ({ month: String(r.month), count: Number(r.n) })),
    pets: {
      active: Number(p.active) || 0,
      archived: Number(p.archived) || 0,
      paid: Number(p.paid) || 0,
      species: countMap(species.rows, "species"),
      perUser: perUserRows,
      created: monthsPets.rows.map((r) => ({ month: String(r.month), count: Number(r.n) })),
    },
    billing: {
      freeLimit: limit,
      overFree: limit === null ? null : over(limit),
      secondOrLater: over(1),
    },
  };
}

const USER_LIST_SQL = `
  SELECT u.id, u.email, u.gender, u.birth_date, u.prefecture, u.status, u.created_at, u.last_login_at, u.last_seen_at, u.login_count,
         (SELECT COUNT(*) FROM pets p WHERE p.user_id = u.id AND p.status = 'active') AS pets,
         (SELECT COUNT(*) FROM pets p WHERE p.user_id = u.id AND p.status = 'active' AND ${SQL_PAID}) AS paid_pets
    FROM users u`;

function adminUserRow(r) {
  return {
    id: String(r.id),
    email: String(r.email),
    gender: String(r.gender),
    birthYear: Number(String(r.birth_date).slice(0, 4)) || null,
    age: ageOf(r.birth_date), // 今年なる年齢
    prefecture: String(r.prefecture),
    status: String(r.status),
    createdAt: String(r.created_at),
    lastLoginAt: r.last_login_at ? String(r.last_login_at) : null,
    lastSeenAt: r.last_seen_at ? String(r.last_seen_at) : null,
    loginCount: Number(r.login_count) || 0,
    pets: Number(r.pets) || 0,
    paidPets: Number(r.paid_pets) || 0,
  };
}

export async function listUsers({ q = "", prefecture = "", offset = 0, limit = 50 } = {}) {
  const where = [];
  const args = [];
  const query = String(q).trim().toLowerCase().slice(0, 100);
  if (query) {
    where.push(`u.email LIKE ? ESCAPE '\\'`);
    args.push(`%${query.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
  }
  if (PREFECTURES.includes(prefecture)) {
    where.push(`u.prefecture = ?`);
    args.push(prefecture);
  }
  const w = where.length ? ` WHERE ${where.join(" AND ")}` : "";
  const c = await db();
  const off = Math.max(0, Math.floor(Number(offset) || 0));
  const lim = Math.min(200, Math.max(1, Math.floor(Number(limit) || 50)));
  const [rows, count] = await c.batch(
    [
      { sql: `${USER_LIST_SQL}${w} ORDER BY u.created_at DESC LIMIT ? OFFSET ?`, args: [...args, lim, off] },
      { sql: `SELECT COUNT(*) AS n FROM users u${w}`, args },
    ],
    "read",
  );
  return { users: rows.rows.map(adminUserRow), total: Number(count.rows[0].n), offset: off, limit: lim };
}

export async function userDetail(id) {
  const c = await db();
  const r = await c.execute({ sql: `${USER_LIST_SQL} WHERE u.id = ?`, args: [String(id)] });
  if (!r.rows[0]) throw new AccountError("利用者が見つかりません。", 404);
  const pets = await c.execute({
    sql: `SELECT *, ${SQL_PAID} AS paid FROM pets WHERE user_id = ? ORDER BY status, created_at`,
    args: [String(id)],
  });
  const usable = new Map((await activePets(String(id))).map((p) => [p.id, p.usable]));
  return {
    user: adminUserRow(r.rows[0]),
    pets: pets.rows.map((p) => ({ ...publicPet(p, usable.get(String(p.id)) ?? false), archivedAt: p.archived_at ? String(p.archived_at) : null })),
  };
}

export async function setUserStatus(id, status) {
  if (!["active", "suspended"].includes(status)) throw new AccountError("状態がちがいます。");
  const c = await db();
  const stmts = [{ sql: `UPDATE users SET status = ?, updated_at = datetime('now') WHERE id = ?`, args: [status, String(id)] }];
  if (status === "suspended") stmts.push({ sql: `DELETE FROM sessions WHERE user_id = ?`, args: [String(id)] });
  await c.batch(stmts, "write");
}

/** 管理者が手で有料扱いにする／無料にもどす（決済をつなぐ前の試用・おわびなど） */
export async function setPetPlan(petId, plan) {
  if (!["paid", "free"].includes(plan)) throw new AccountError("プランがちがいます。");
  const c = await db();
  const r = await c.execute({
    sql:
      plan === "paid"
        ? `UPDATE pets SET plan = 'paid', billing_status = 'comped', updated_at = datetime('now') WHERE id = ?`
        : `UPDATE pets SET plan = 'free', billing_status = 'none', paid_until = NULL, updated_at = datetime('now') WHERE id = ?`,
    args: [String(petId)],
  });
  if (!r.rowsAffected) throw new AccountError("ペットが見つかりません。", 404);
}

/** パスワードを忘れた方のために、管理者が仮のパスワードを発行する（画面に一度だけ表示） */
export async function issueTempPassword(id) {
  const temp = randomBytes(9).toString("base64url");
  const c = await db();
  const r = await c.execute({ sql: `UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?`, args: [await hashPassword(temp), String(id)] });
  if (!r.rowsAffected) throw new AccountError("利用者が見つかりません。", 404);
  await c.execute({ sql: `DELETE FROM sessions WHERE user_id = ?`, args: [String(id)] });
  return temp;
}

export async function adminDeleteUser(id) {
  await removeUser(String(id));
}

/** 表計算ソフトで開ける CSV（先頭が = + - @ の値は式として動かないよう ' を付ける） */
export async function usersCsv() {
  const c = await db();
  const r = await c.execute(`${USER_LIST_SQL} ORDER BY u.created_at`);
  const cell = (v) => {
    let s = String(v ?? "");
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const jst = (s) => (s ? new Date(`${String(s).replace(" ", "T")}Z`).getTime() + 9 * 3600_000 : null);
  const fmt = (s) => (s ? new Date(jst(s)).toISOString().slice(0, 16).replace("T", " ") : "");
  const head = ["登録日時", "メールアドレス", "性別", "生年", "今年なる年齢", "都道府県", "登録中のペット", "有料のペット", "最後に使った日時", "ログイン回数", "状態"];
  const lines = r.rows.map(adminUserRow).map((u) =>
    [fmt(u.createdAt), u.email, u.gender, u.birthYear ?? "", u.age ?? "", u.prefecture, u.pets, u.paidPets, fmt(u.lastSeenAt), u.loginCount, u.status === "active" ? "利用中" : "停止中"]
      .map(cell)
      .join(","),
  );
  return `﻿${[head.join(","), ...lines].join("\r\n")}\r\n`;
}
