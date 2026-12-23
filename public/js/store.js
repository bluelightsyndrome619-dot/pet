// データはこの端末のブラウザの中（IndexedDB）に保存する。サーバーには残らない
// （サーバーにあるのは、アカウントと、ペットの名前・種類の台帳だけ。public/js/account.js）
// ペットには ownerId（アカウントのID）を付け、ログイン中のアカウントのペットだけを見せる。
// 同じ端末を家族で別々のアカウントで使っても、ほかの人のペットは一覧に出ない（端末の中の暗号化ではない）
// - pets: ペットのプロフィール
// - visits: 受診ごとの説明とまとめ
// - photos: 皮膚・傷などの写真（画像そのものも保存）
// - histories: 「これまでの受診歴」のまとめ（ペットごとに最新の1件）
// - daily: 日々の記録（ペットごと・1日1件。日記・元気食欲・ごはん・体重・水・うんち・散歩）
// - dailySummaries: 日々の経過のAIまとめ（ペットごとに最新の1件）

const DB_NAME = "medikataru-pet";
const DB_VERSION = 2; // 2: daily・dailySummaries を追加（今までの記録はそのまま）
let dbPromise;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("pets")) db.createObjectStore("pets", { keyPath: "id" });
      if (!db.objectStoreNames.contains("visits")) {
        db.createObjectStore("visits", { keyPath: "id" }).createIndex("petId", "petId");
      }
      if (!db.objectStoreNames.contains("photos")) {
        const s = db.createObjectStore("photos", { keyPath: "id" });
        s.createIndex("petId", "petId");
        s.createIndex("visitId", "visitId");
      }
      if (!db.objectStoreNames.contains("histories")) db.createObjectStore("histories", { keyPath: "petId" });
      if (!db.objectStoreNames.contains("daily")) {
        db.createObjectStore("daily", { keyPath: "id" }).createIndex("petId", "petId");
      }
      if (!db.objectStoreNames.contains("dailySummaries")) db.createObjectStore("dailySummaries", { keyPath: "petId" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

const done = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    let result;
    Promise.resolve(fn(t.objectStore(store))).then((r) => (result = r), reject);
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error("保存できませんでした"));
  });
}

export const newId = () =>
  (crypto.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`).replace(/-/g, "").slice(0, 16);

const get = (store, key) => tx(store, "readonly", (s) => done(s.get(key)));
const put = (store, value) => tx(store, "readwrite", (s) => done(s.put(value))).then(() => value);
const del = (store, key) => tx(store, "readwrite", (s) => done(s.delete(key)));
const all = (store) => tx(store, "readonly", (s) => done(s.getAll()));
const byIndex = (store, index, key) => tx(store, "readonly", (s) => done(s.index(index).getAll(key)));

// ---------- ログイン中のアカウント ----------
let owner = null; // null のとき（サーバーなしで開いたお試し）は、すべてのペットを見せる
export const setOwner = (id) => {
  owner = id || null;
};
const mine = (p) => Boolean(p) && (!owner || p.ownerId === owner);

/** アカウントができる前に登録したペット（ownerId なし）を、このアカウントのものにする */
export async function claimPets() {
  if (!owner) return [];
  const claimed = [];
  for (const p of await all("pets")) {
    if (!p.ownerId) claimed.push(await put("pets", { ...p, ownerId: owner }));
  }
  return claimed;
}

// ---------- ペット ----------
export const listPets = async () => (await all("pets")).filter(mine).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
export const getPet = async (id) => {
  const p = await get("pets", id);
  return mine(p) ? p : undefined;
};
export const savePet = (pet) =>
  put("pets", { createdAt: new Date().toISOString(), ...pet, ...(owner ? { ownerId: owner } : {}), updatedAt: new Date().toISOString() });

/** 退会したとき：このアカウントのペットの記録・写真を、この端末から消す */
export async function deleteOwnerData() {
  for (const p of await listPets()) await deletePet(p.id);
}

export async function deletePet(id) {
  for (const d of await listDaily(id)) await del("daily", d.id);
  await del("dailySummaries", id);
  for (const v of await listVisits(id)) await del("visits", v.id);
  for (const p of await listPhotos(id)) await del("photos", p.id);
  await del("histories", id);
  await del("pets", id);
}

// ---------- 受診 ----------
// 受診日（新しい順）→ 作成日時（新しい順）
const byDateDesc = (a, b) => (b.date || "").localeCompare(a.date || "") || b.createdAt.localeCompare(a.createdAt);

export const listVisits = async (petId) => (await byIndex("visits", "petId", petId)).sort(byDateDesc);
export const getVisit = (id) => get("visits", id);
export const saveVisit = (visit) => put("visits", visit);
export async function deleteVisit(id) {
  // 写真は消さず、受診とのつながりだけ外す
  for (const p of await byIndex("photos", "visitId", id)) await put("photos", { ...p, visitId: null });
  await del("visits", id);
}

// ---------- 写真 ----------
export const listPhotos = async (petId) =>
  (await byIndex("photos", "petId", petId)).sort((a, b) => (b.date || "").localeCompare(a.date || "") || b.createdAt.localeCompare(a.createdAt));
export const listVisitPhotos = async (visitId) => (await byIndex("photos", "visitId", visitId)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
export const getPhoto = (id) => get("photos", id);
export const savePhoto = (photo) => put("photos", photo);
export const deletePhoto = (id) => del("photos", id);

// ---------- 受診歴のまとめ ----------
export const getHistory = (petId) => get("histories", petId);
export const saveHistory = (history) => put("histories", history);

// ---------- 日々の記録 ----------
export const dailyId = (petId, date) => `${petId}_${date}`;
// 日付の新しい順
export const listDaily = async (petId) => (await byIndex("daily", "petId", petId)).sort((a, b) => b.date.localeCompare(a.date));
export const getDaily = (petId, date) => get("daily", dailyId(petId, date));
export const saveDaily = (entry) => put("daily", { ...entry, id: dailyId(entry.petId, entry.date), updatedAt: new Date().toISOString() });
export const deleteDaily = (petId, date) => del("daily", dailyId(petId, date));
export const getDailySummary = (petId) => get("dailySummaries", petId);
export const saveDailySummary = (summary) => put("dailySummaries", summary);

// ---------- バックアップ ----------
const blobToDataUrl = (blob) =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });

// ログイン中のアカウントのペットの記録だけを選ぶ
async function ownedAll(store) {
  const ids = new Set((await listPets()).map((p) => p.id));
  return (await all(store)).filter((x) => ids.has(x.petId));
}

export async function exportAll() {
  const photos = await ownedAll("photos");
  return {
    app: "medikataru-for-pet",
    version: 2,
    exportedAt: new Date().toISOString(),
    pets: (await listPets()).map(({ ownerId, ...p }) => p), // ほかのアカウントでも読みこめるよう、持ち主は外す
    visits: await ownedAll("visits"),
    histories: await ownedAll("histories"),
    daily: await ownedAll("daily"),
    dailySummaries: await ownedAll("dailySummaries"),
    photos: await Promise.all(photos.map(async (p) => ({ ...p, blob: p.blob ? await blobToDataUrl(p.blob) : null }))),
  };
}

/** AIに渡すテキスト・数値の内容が変わったかを判定する。画像本体は含めない。 */
export async function summaryFingerprint(value) {
  const json = JSON.stringify(value);
  if (!globalThis.crypto?.subtle) return `v2:${json}`;
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json));
  return "v2:" + [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function importAll(data) {
  if (!data || data.app !== "medikataru-for-pet" || ![1, 2].includes(data.version)) {
    throw new Error("MediKataru for pet のバックアップファイルではありません。");
  }
  const names = ["pets", "visits", "histories", "daily", "dailySummaries", "photos"];
  const invalid = () => new Error("バックアップの内容に問題があります。元のファイルは変更されません。");
  const conflict = () => new Error("この端末の別のアカウントの記録と重なっています。元のアカウント、または別のブラウザで読み込んでください。");
  const validId = (id) => typeof id === "string" && /^[A-Za-z0-9_-]{4,64}$/.test(id);
  const rows = {};
  const importOwner = owner;
  for (const name of names) {
    const list = data[name] ?? [];
    if (!Array.isArray(list) || list.some((v) => !v || typeof v !== "object" || Array.isArray(v))) throw invalid();
    rows[name] = list.map((v) => ({ ...v }));
  }
  const petIds = new Set();
  for (const p of rows.pets) {
    if (!validId(p.id) || petIds.has(p.id) || typeof p.name !== "string" || typeof p.createdAt !== "string") throw invalid();
    petIds.add(p.id);
    delete p.ownerId; // ファイル中の持ち主を信用しない
    if (importOwner) p.ownerId = importOwner;
  }
  for (const name of names.slice(1)) {
    const keys = new Set();
    for (const r of rows[name]) {
      if (!petIds.has(r.petId)) throw invalid();
      const key = name === "histories" || name === "dailySummaries" ? r.petId : r.id;
      if (name === "daily") {
        if (typeof r.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(r.date) || key !== dailyId(r.petId, r.date)) throw invalid();
      } else if (!validId(key)) throw invalid();
      if (keys.has(key)) throw invalid();
      keys.add(key);
      if (name === "photos") {
        if (r.blob != null) {
          // バックアップから外部URLに通信しない。書き出した画像 data URL だけを復元する。
          if (typeof r.blob !== "string" || !/^data:image\/(?:jpeg|jpg|png|webp|gif|avif|heic|heif);base64,/i.test(r.blob)) throw invalid();
          try {
            const comma = r.blob.indexOf(",");
            const mime = r.blob.slice(5, r.blob.indexOf(";"));
            const bytes = Uint8Array.from(atob(r.blob.slice(comma + 1)), (c) => c.charCodeAt(0));
            r.blob = new Blob([bytes], { type: mime });
          } catch { throw invalid(); }
        }
      }
    }
  }
  const db = await open();
  // すべての確認と書き込みを同じトランザクションで行う。
  // 別アカウントのペット・受診・写真等とIDが衝突すれば、1件も上書きしない。
  const t = db.transaction(names, "readwrite");
  const completed = new Promise((resolve, reject) => {
    t.oncomplete = resolve;
    t.onabort = () => reject(t.error || new Error("バックアップを読み込めませんでした。"));
    t.onerror = () => reject(t.error);
  });
  completed.catch(() => {}); // 検証の途中で中断する場合も未処理拒否にしない
  try {
    if (owner !== importOwner) throw conflict();
    const existing = new Map((await done(t.objectStore("pets").getAll())).map((p) => [p.id, p]));
    for (const p of rows.pets) {
      const old = existing.get(p.id);
      if (old && (old.ownerId || null) !== importOwner) throw conflict();
    }
    for (const name of names.slice(1)) {
      const os = t.objectStore(name);
      for (const r of rows[name]) {
        const key = name === "histories" || name === "dailySummaries" ? r.petId : r.id;
        const old = await done(os.get(key));
        // 子レコードが別のペットのIDと重なる場合も、上書きを拒否する
        if (old && old.petId !== r.petId) throw conflict();
        if (name === "photos" && r.visitId) {
          const assigned = rows.visits.find((v) => v.id === r.visitId) || await done(t.objectStore("visits").get(r.visitId));
          if (assigned && assigned.petId !== r.petId) throw conflict();
        }
      }
    }
    if (owner !== importOwner) throw conflict();
    for (const name of names) for (const r of rows[name]) await done(t.objectStore(name).put(r));
    await completed;
  } catch (e) {
    try { t.abort(); } catch { /* すでに中断している */ }
    await completed.catch(() => {});
    throw e;
  }
  return { pets: rows.pets.length, visits: rows.visits.length, photos: rows.photos.length, daily: rows.daily.length };
}

// バックアップの声かけ用：記録の数と、いちばん古い記録の日時
export async function dataSummary() {
  const [visits, photos, daily] = await Promise.all([ownedAll("visits"), ownedAll("photos"), ownedAll("daily")]);
  const firstAt = [...visits, ...photos, ...daily].map((x) => x.createdAt).filter(Boolean).sort()[0] || null;
  return { visits: visits.length, photos: photos.length, daily: daily.length, firstAt };
}

// 保存容量の目安（対応ブラウザのみ）。ブラウザに「消さないで」とお願いもしておく
export async function storageInfo() {
  try {
    await navigator.storage?.persist?.();
    const est = await navigator.storage?.estimate?.();
    return est ? { usage: est.usage || 0, quota: est.quota || 0 } : null;
  } catch {
    return null;
  }
}
