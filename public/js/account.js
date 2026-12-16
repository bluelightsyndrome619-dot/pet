// アカウント：登録・ログイン・プロフィール、ペットの台帳（ペットごとの課金の単位）とのやりとり
//
// - ログインのしるしは、サーバーが JavaScript から読めない Cookie に入れる。ここでは持たない
// - 電波がないときでも記録を見られるよう、最後にログインしたアカウントの ID とメールアドレスだけを
//   この端末（localStorage）に覚えておく。性別・生年・都道府県は端末に残さない
// - ペットを登録・名前を変更・削除したら、サーバーの台帳にも伝える（台帳の1匹＝課金の1単位）

import * as store from "./store.js";
import { h, $, $$, toast, confirmDialog, openSheet, today } from "./ui.js";

export const GENDERS = ["女性", "男性", "その他", "回答しない"];
const REGIONS = [
  ["北海道・東北", ["北海道", "青森県", "岩手県", "宮城県", "秋田県", "山形県", "福島県"]],
  ["関東", ["茨城県", "栃木県", "群馬県", "埼玉県", "千葉県", "東京都", "神奈川県"]],
  ["中部", ["新潟県", "富山県", "石川県", "福井県", "山梨県", "長野県", "岐阜県", "静岡県", "愛知県"]],
  ["近畿", ["三重県", "滋賀県", "京都府", "大阪府", "兵庫県", "奈良県", "和歌山県"]],
  ["中国", ["鳥取県", "島根県", "岡山県", "広島県", "山口県"]],
  ["四国", ["徳島県", "香川県", "愛媛県", "高知県"]],
  ["九州・沖縄", ["福岡県", "佐賀県", "長崎県", "熊本県", "大分県", "宮崎県", "鹿児島県", "沖縄県"]],
  ["その他", ["海外"]],
];

const CACHE_KEY = "mkp-account";
let ctx;
let user = null; // サーバーから受け取った利用者（ログイン中のみ）
let pets = []; // サーバーの台帳にあるペット
let plan = null; // 無料の枠など

export function initAccount(context) {
  ctx = context;
}

// ---------- 状態 ----------
export const current = () => user;
export const loggedIn = () => Boolean(user);
export const planInfo = () => plan;
/** 台帳の情報（使えるか・有料か）。台帳に無ければ undefined */
export const petInfo = (localId) => pets.find((p) => p.localId === localId);

function readCache() {
  try {
    const v = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
    return v && v.id ? v : null;
  } catch {
    return null;
  }
}
function writeCache(u) {
  try {
    if (u) localStorage.setItem(CACHE_KEY, JSON.stringify({ id: u.id, email: u.email }));
    else localStorage.removeItem(CACHE_KEY);
  } catch {
    /* 保存できなくても、この画面では使える */
  }
}

function setState(data) {
  user = data?.user || null;
  if (data?.pets) pets = data.pets;
  if (data?.plan) plan = data.plan;
  if (!user) {
    pets = [];
    plan = null;
  }
  writeCache(user);
  store.setOwner(user?.id || null);
}

/** 電波がない・サーバーが眠っているあいだは、最後にログインしたアカウントで記録を見られるようにする */
export function useCached() {
  const c = readCache();
  if (c) {
    user = { ...c, cached: true };
    store.setOwner(c.id);
  }
  return Boolean(c);
}

// ---------- サーバーとのやりとり ----------
async function api(path, { method = "GET", body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
      credentials: "same-origin",
    });
  } catch {
    const err = new Error("サーバーにつながりませんでした。電波のよいところで、もう一度お試しください。");
    err.offline = true;
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || "うまくいきませんでした。もう一度お試しください。");
    err.status = res.status;
    err.code = data.code;
    if (data.code === "login_required") loggedOut();
    throw err;
  }
  return data;
}

/** サーバーに「今ログインしているか」を聞く。'ok' / 'logged_out' / 'offline' */
export async function refresh() {
  try {
    const data = await api("/api/auth/me");
    setState(data);
    await afterLogin();
    return "ok";
  } catch (e) {
    if (e.status === 401) return "logged_out";
    return "offline";
  }
}

/** ログインが切れた：端末の覚えを消し、ログインの画面へ */
function loggedOut() {
  const was = Boolean(user);
  setState(null);
  if (was && ctx) {
    toast("ログインが切れました。もう一度ログインしてください");
    ctx.render();
  }
}

/** ログインした直後：アカウントを作る前のペットを引き取り、台帳とそろえる */
async function afterLogin() {
  await store.claimPets();
  await syncPets();
}

/** 端末のペットのうち、台帳に無いものを登録する（無料の枠を超えるときは登録しない） */
export async function syncPets() {
  if (!user || user.cached) return;
  const local = await store.listPets();
  for (const p of local) {
    if (petInfo(p.id)) continue;
    try {
      const r = await api("/api/pets", { method: "POST", body: { localId: p.id, name: p.name, species: p.species } });
      pets = r.pets;
      plan = r.plan;
    } catch (e) {
      if (e.offline) return;
      if (e.code !== "pet_limit") console.warn(e);
    }
  }
}

/** 新しいペットを台帳に登録する（端末に保存する前に呼ぶ）。登録できないときは理由のエラーを投げる */
export async function registerPet(pet) {
  if (!ctx.serverMode()) return;
  if (user?.cached) {
    // サーバーが眠っているあいだに開いた場合は、まず起きているかを確かめる
    if ((await refresh()) !== "ok") throw new Error("ペットの登録は、サーバーにつながってからお願いします。電波のよいところで、少し待ってからお試しください。");
  }
  const r = await api("/api/pets", { method: "POST", body: { localId: pet.id, name: pet.name, species: pet.species } });
  pets = r.pets;
  plan = r.plan;
}

/** 名前・種類を変えたとき（失敗しても、次に開いたときにそろえる必要はないので知らせない） */
export function updatePet(pet) {
  if (!ctx.serverMode() || !user || user.cached) return;
  api("/api/pets", { method: "POST", body: { localId: pet.id, name: pet.name, species: pet.species } })
    .then((r) => {
      pets = r.pets;
      plan = r.plan;
    })
    .catch(() => {});
}

/** アカウントから外す（課金の数に入らなくなる） */
export async function unregisterPet(localId) {
  if (!ctx.serverMode()) return;
  const r = await api(`/api/pets/${encodeURIComponent(localId)}`, { method: "DELETE" });
  pets = r.pets;
  plan = r.plan;
}

/** AI でまとめる前に、ペットが台帳に入っているかを確かめる（入っていなければ登録する） */
export async function ensurePet(pet) {
  if (!pet?.id || !ctx.serverMode() || petInfo(pet.id)) return;
  await registerPet(pet);
}

/** ほかの端末で登録して、この端末には無いペット */
export async function remoteOnlyPets() {
  const local = new Set((await store.listPets()).map((p) => p.id));
  return pets.filter((p) => !local.has(p.localId));
}

const planText = () => {
  if (!plan) return "";
  return plan.freeLimit === null ? "今は何匹でも無料で登録できます。" : `無料で登録できるのは${plan.freeLimit}匹までです（今 ${plan.freeUsed}匹）。`;
};

/** ペットの台帳の状態をひとことで */
export function petBadge(localId) {
  const p = petInfo(localId);
  if (!p) return "";
  if (p.paid) return `<span class="badge badge-soft">有料プラン</span>`;
  if (!p.usable) return `<span class="badge badge-warn">無料の枠をこえています</span>`;
  return "";
}

// ============================================================
// ログイン・新規登録の画面
// ============================================================

const intro = () => `
  <section class="hero hero-compact">
    <div class="hero-text">
      <p class="eyebrow">MediKataru for pet</p>
      <p class="lead">動物病院での説明を、家族みんなにわかる言葉で。録音するだけで、むずかしい説明をやさしくまとめます。</p>
    </div>
  </section>`;

export function viewLogin(query, message = "") {
  document.title = "ログイン | MediKataru for pet";
  const next = query?.get("next") || "";
  ctx.app.innerHTML = `
    ${intro()}
    <h1>ログイン</h1>
    <form class="card stack" id="login-form" novalidate>
      <div>
        <label for="login-email">メールアドレス</label>
        <input id="login-email" name="email" type="email" inputmode="email" autocomplete="username" required maxlength="254">
      </div>
      <div>
        <label for="login-password">パスワード</label>
        <input id="login-password" name="password" type="password" autocomplete="current-password" required maxlength="128">
        <label class="check-inline"><input type="checkbox" data-show="login-password"> パスワードを表示する</label>
      </div>
      <div id="login-error" class="alert alert-error" role="alert" ${message ? "" : "hidden"}>${h(message)}</div>
      <button class="btn btn-primary btn-big">ログインする</button>
    </form>
    <section class="card stack-sm">
      <h2 class="section-title">はじめての方</h2>
      <p class="muted">メールアドレスとパスワードを決めて、アカウントを作ってください。今までこの端末で使っていた記録は、そのまま引きつげます。</p>
      <a class="btn btn-accent btn-wide" href="#/register${next ? `?next=${encodeURIComponent(next)}` : ""}">新しくアカウントを作る</a>
    </section>
    <details class="card">
      <summary>パスワードを忘れたとき</summary>
      <p class="muted">運営者にお問い合わせください。ご本人と確かめたうえで、仮のパスワードをお伝えします。ログインしたら「設定 → アカウント」でパスワードを変えてください。</p>
    </details>
    <p class="center"><a class="text-link small" href="#/admin">管理者の方へ</a></p>`;

  bindShowPassword();
  const form = $("#login-form");
  form.onsubmit = async (e) => {
    e.preventDefault();
    const err = $("#login-error");
    const email = form.email.value.trim();
    const password = form.password.value;
    if (!email || !password) {
      err.hidden = false;
      err.textContent = "メールアドレスとパスワードを入れてください。";
      return;
    }
    const btn = form.querySelector("button.btn-primary");
    btn.disabled = true;
    try {
      setState(await api("/api/auth/login", { method: "POST", body: { email, password } }));
      await afterLogin();
      toast("ログインしました");
      ctx.go(safeNext(next));
    } catch (ex) {
      err.hidden = false;
      err.textContent = ex.message;
      btn.disabled = false;
    }
  };
}

const safeNext = (next) => (/^#\/(?!login|register)[\w/?=&%-]*$/.test(next) ? next : "#/");

function prefectureOptions(selected = "") {
  return `<option value="">選んでください</option>${REGIONS.map(
    ([region, list]) => `<optgroup label="${h(region)}">${list.map((p) => `<option ${p === selected ? "selected" : ""}>${h(p)}</option>`).join("")}</optgroup>`,
  ).join("")}`;
}

/** 西暦の年に和暦を添える（例：1989年（平成元年）） */
function warekiText(y) {
  const eras = [["令和", 2019], ["平成", 1989], ["昭和", 1926], ["大正", 1912], ["明治", 1868]];
  const [name, start] = eras.find(([, s]) => y >= s);
  const n = y - start + 1;
  return `${name}${n === 1 ? "元" : n}年`;
}

/** 生まれた年の選択肢（新しい年から順に） */
function birthYearOptions(selected) {
  const now = Number(today().slice(0, 4));
  const sel = Number(selected) || 0;
  const years = Array.from({ length: now - 1900 + 1 }, (_, i) => now - i);
  return `<option value="">選んでください</option>${years
    .map((y) => `<option value="${y}" ${y === sel ? "selected" : ""}>${y}年（${warekiText(y)}）</option>`)
    .join("")}`;
}

function profileFields(u = {}, idp = "reg") {
  return `
    <fieldset class="tiles">
      <legend class="label">性別 <span class="req">必須</span></legend>
      ${GENDERS.map(
        (g) => `
        <label class="tile">
          <input type="radio" name="gender" value="${h(g)}" ${u.gender === g ? "checked" : ""} required>
          <span>${h(g)}</span>
        </label>`,
      ).join("")}
    </fieldset>
    <div class="grid-2">
      <div>
        <label for="${idp}-birth">生まれた年 <span class="req">必須</span> <span class="hint">月日は聞きません</span></label>
        <select id="${idp}-birth" name="birthYear" autocomplete="bday-year" required>${birthYearOptions(u.birthYear)}</select>
      </div>
      <div>
        <label for="${idp}-pref">お住まいの都道府県 <span class="req">必須</span></label>
        <select id="${idp}-pref" name="prefecture" autocomplete="address-level1" required>${prefectureOptions(u.prefecture)}</select>
      </div>
    </div>`;
}

function readProfile(form) {
  const fd = new FormData(form);
  return { gender: String(fd.get("gender") || ""), birthYear: String(fd.get("birthYear") || ""), prefecture: String(fd.get("prefecture") || "") };
}

function bindShowPassword(root = document) {
  $$("[data-show]", root).forEach((c) => {
    c.onchange = () => {
      const input = document.getElementById(c.dataset.show);
      if (input) input.type = c.checked ? "text" : "password";
    };
  });
}

export function viewRegister(query) {
  document.title = "アカウントを作る | MediKataru for pet";
  const next = query?.get("next") || "";
  ctx.app.innerHTML = `
    ${ctx.back(`#/login${next ? `?next=${encodeURIComponent(next)}` : ""}`, "ログインにもどる")}
    <h1>アカウントを作る</h1>
    <p class="muted">次から、このメールアドレスとパスワードでログインして使います。</p>
    <form class="stack" id="reg-form" novalidate>
      <div>
        <label for="reg-email">メールアドレス <span class="req">必須</span></label>
        <input id="reg-email" name="email" type="email" inputmode="email" autocomplete="email" required maxlength="254" placeholder="例：pet@example.com">
      </div>
      <div>
        <label for="reg-password">パスワード <span class="req">必須</span> <span class="hint">8文字以上。ほかのサービスと同じものは避けてください</span></label>
        <input id="reg-password" name="password" type="password" autocomplete="new-password" required minlength="8" maxlength="128">
      </div>
      <div>
        <label for="reg-password2">パスワード（確認のため、もう一度）</label>
        <input id="reg-password2" name="password2" type="password" autocomplete="new-password" required minlength="8" maxlength="128">
        <label class="check-inline"><input type="checkbox" data-show="reg-password"> パスワードを表示する</label>
      </div>
      ${profileFields({}, "reg")}
      <section class="card card-quiet stack-sm">
        <h2 class="section-title">お預かりする情報について</h2>
        <ul class="big-list small">
          <li>メールアドレス・パスワード・性別・生まれた年・お住まいの都道府県と、登録したペットの名前・種類を、このアプリのサーバーに保存します。</li>
          <li>パスワードは元にもどせない形（ハッシュ）にして保存し、運営者も見ることはできません。</li>
          <li>性別・生まれた年・都道府県は、利用者の数や傾向の集計（どのような方に使われているか）と、サービスの改善に使います。</li>
          <li>ペットの名前・種類は、ペットごとのご利用（今後の有料プランを含む）の管理に使います。</li>
          <li>受診の説明・まとめ・日々の記録・写真は、これまでどおり、この端末の中だけに保存します。</li>
        </ul>
        <label class="choice"><input type="checkbox" name="agreed" required><span>上の内容に同意します</span></label>
      </section>
      <div id="reg-error" class="alert alert-error" role="alert" hidden></div>
      <button class="btn btn-primary btn-big">アカウントを作る</button>
    </form>`;

  const form = $("#reg-form");
  // 「表示する」で確認欄もいっしょに切り替える
  bindShowPassword();
  $("[data-show='reg-password']").addEventListener("change", (e) => (form.password2.type = e.target.checked ? "text" : "password"));
  form.onsubmit = async (e) => {
    e.preventDefault();
    const err = $("#reg-error");
    const fail = (msg, el) => {
      err.hidden = false;
      err.textContent = msg;
      el?.focus();
    };
    const email = form.email.value.trim();
    const password = form.password.value;
    const profile = readProfile(form);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail("メールアドレスを正しく入れてください。", form.email);
    if (password.length < 8) return fail("パスワードは8文字以上にしてください。", form.password);
    if (password !== form.password2.value) return fail("確認のためのパスワードが一致しません。", form.password2);
    if (!profile.gender) return fail("性別を選んでください。", $('input[name="gender"]', form));
    if (!profile.birthYear) return fail("生まれた年を選んでください。", form.birthYear);
    if (!profile.prefecture) return fail("お住まいの都道府県を選んでください。", form.prefecture);
    if (!form.agreed.checked) return fail("お預かりする情報についての同意が必要です。", form.agreed);
    const btn = form.querySelector("button.btn-primary");
    btn.disabled = true;
    try {
      setState(await api("/api/auth/register", { method: "POST", body: { email, password, ...profile, agreed: true } }));
      const claimed = await store.claimPets();
      await syncPets();
      toast(claimed.length ? `アカウントを作りました。この端末の記録（${claimed.length}匹分）を引きつぎました` : "アカウントを作りました");
      ctx.go(safeNext(next));
    } catch (ex) {
      btn.disabled = false;
      fail(ex.message);
    }
  };
}

// ============================================================
// 設定画面の「アカウント」
// ============================================================

export async function accountSectionHtml() {
  if (!ctx.serverMode()) return "";
  if (!user || user.cached) {
    return `<p class="muted">${user ? `${h(user.email)} でログインしています。` : ""}サーバーにつながると、アカウントの情報の確認や変更ができます。</p>`;
  }
  const remote = await remoteOnlyPets();
  return `
    <dl class="flag-dl">
      <div><dt>メールアドレス</dt><dd>${h(user.email)}</dd></div>
      <div><dt>性別</dt><dd>${h(user.gender)}</dd></div>
      <div><dt>生まれた年</dt><dd>${user.birthYear ? `${user.birthYear}年（${warekiText(user.birthYear)}）` : "—"}</dd></div>
      <div><dt>お住まい</dt><dd>${h(user.prefecture)}</dd></div>
    </dl>
    <h3 class="sub-title">登録しているペット</h3>
    <p class="muted small">${h(planText())}</p>
    ${
      pets.length
        ? `<ul class="kv-list">${pets
            .map(
              (p) => `<li><span>${h(p.name)}（${h(p.species)}）${remote.includes(p) ? `<br><small class="muted">この端末にはありません</small>` : ""}</span>
                <b>${p.paid ? "有料プラン" : p.usable ? "無料" : "無料の枠をこえています"}</b></li>`,
            )
            .join("")}</ul>`
        : `<p class="muted">まだありません。</p>`
    }
    ${
      remote.length
        ? `<p class="muted small">ほかの端末で登録したペットは、最初の画面の「ほかの端末で登録したペット」から、この端末でも使えます。もう使わないペットは、ここでアカウントから外せます。</p>
           <div class="stack-sm">${remote.map((p) => `<button type="button" class="btn btn-sm" data-unregister="${h(p.localId)}">${h(p.name)}をアカウントから外す</button>`).join("")}</div>`
        : ""
    }
    <div class="stack-sm account-actions">
      <button type="button" class="btn btn-wide" id="acc-profile">登録内容を変える</button>
      <button type="button" class="btn btn-wide" id="acc-password">パスワードを変える</button>
      <button type="button" class="btn btn-primary btn-wide" id="acc-logout">ログアウト</button>
      <button type="button" class="btn btn-danger-ghost" id="acc-delete">アカウントを削除する（退会）</button>
    </div>`;
}

export function bindAccountSection(root) {
  if (!user || user.cached || !$("#acc-logout", root)) return;
  $("#acc-logout", root).onclick = async () => {
    const ok = await confirmDialog({
      title: "ログアウトしますか？",
      message: "記録と写真はこの端末に残ります。もう一度ログインすると見られます。",
      ok: "ログアウト",
    });
    if (!ok) return;
    try {
      await api("/api/auth/logout", { method: "POST", body: {} });
    } catch {
      /* 電波がなくても、この端末ではログアウトする */
    }
    setState(null);
    toast("ログアウトしました");
    ctx.go("#/login");
  };

  $("#acc-profile", root).onclick = async () => {
    const { value, dialog } = await openSheet(
      `<form method="dialog" class="sheet-body stack" id="profile-form">
        <h2 class="sheet-title">登録内容を変える</h2>
        ${profileFields(user, "prof")}
        <div class="sheet-actions">
          <button value="cancel" class="btn" formnovalidate>やめる</button>
          <button value="ok" class="btn btn-primary">保存する</button>
        </div>
      </form>`,
      { label: "登録内容を変える" },
    );
    if (value !== "ok") return;
    try {
      const r = await api("/api/auth/profile", { method: "POST", body: readProfile($("#profile-form", dialog)) });
      user = r.user;
      toast("保存しました");
      ctx.render();
    } catch (e) {
      toast(e.message);
    }
  };

  $("#acc-password", root).onclick = async () => {
    const { value, dialog } = await openSheet(
      `<form method="dialog" class="sheet-body stack" id="pw-form">
        <h2 class="sheet-title">パスワードを変える</h2>
        <div><label for="pw-current">今のパスワード</label><input id="pw-current" name="current" type="password" autocomplete="current-password" required></div>
        <div><label for="pw-next">新しいパスワード <span class="hint">8文字以上</span></label><input id="pw-next" name="next" type="password" autocomplete="new-password" minlength="8" maxlength="128" required></div>
        <p class="muted small">変えると、ほかの端末ではログインし直しになります。</p>
        <div class="sheet-actions">
          <button value="cancel" class="btn" formnovalidate>やめる</button>
          <button value="ok" class="btn btn-primary">変える</button>
        </div>
      </form>`,
      { label: "パスワードを変える" },
    );
    if (value !== "ok") return;
    const f = $("#pw-form", dialog);
    try {
      await api("/api/auth/password", { method: "POST", body: { current: f.current.value, next: f.next.value } });
      toast("パスワードを変えました");
    } catch (e) {
      toast(e.message);
    }
  };

  $("#acc-delete", root).onclick = async () => {
    const { value, dialog } = await openSheet(
      `<form method="dialog" class="sheet-body stack" id="del-form">
        <h2 class="sheet-title">アカウントを削除しますか？</h2>
        <p>サーバーにあるアカウントの情報と、ペットの登録が消えます。<b>この端末の記録と写真も消え、元にもどせません。</b>残したい場合は、先に「設定 → バックアップ」で書き出してください。</p>
        <div><label for="del-pw">確認のため、パスワードを入れてください</label><input id="del-pw" name="password" type="password" autocomplete="current-password" required></div>
        <div class="sheet-actions">
          <button value="cancel" class="btn" formnovalidate>やめる</button>
          <button value="ok" class="btn btn-danger">削除する</button>
        </div>
      </form>`,
      { label: "アカウントを削除する" },
    );
    if (value !== "ok") return;
    try {
      await api("/api/auth/delete", { method: "POST", body: { password: $("#del-form", dialog).password.value } });
      await store.deleteOwnerData();
      setState(null);
      toast("アカウントを削除しました");
      ctx.go("#/login");
    } catch (e) {
      toast(e.message);
    }
  };

  $$("[data-unregister]", root).forEach((b) => {
    b.onclick = async () => {
      const p = petInfo(b.dataset.unregister);
      const ok = await confirmDialog({
        title: `${p?.name || "このペット"}をアカウントから外しますか？`,
        message: "ほかの端末にある記録は消えませんが、その端末でもAIでまとめられなくなります。",
        ok: "外す",
        danger: true,
      });
      if (!ok) return;
      try {
        await unregisterPet(b.dataset.unregister);
        toast("外しました");
        ctx.render();
      } catch (e) {
        toast(e.message);
      }
    };
  });
}

// ============================================================
// 最初の画面：ほかの端末で登録したペット
// ============================================================

export async function remotePetsHtml() {
  if (!user || user.cached) return "";
  const remote = await remoteOnlyPets();
  if (!remote.length) return "";
  return `
    <section class="card stack-sm">
      <h2 class="section-title"><span class="section-icon" aria-hidden="true">📲</span>ほかの端末で登録したペット</h2>
      <p class="muted small">この端末でも使えます。記録と写真は端末ごとに保存されるため、ほかの端末の記録を移すときは、その端末で「設定 → バックアップ」から書き出して、この端末で読み込んでください。</p>
      <div class="stack-sm">${remote
        .map((p) => `<button type="button" class="btn btn-wide" data-adopt="${h(p.localId)}">${h(p.name)}（${h(p.species)}）をこの端末でも使う</button>`)
        .join("")}</div>
    </section>`;
}

export function bindRemotePets(root) {
  $$("[data-adopt]", root).forEach((b) => {
    b.onclick = async () => {
      const p = petInfo(b.dataset.adopt);
      if (!p) return;
      await store.savePet({ id: p.localId, name: p.name, species: p.species, breed: "", sex: "", birthday: "", note: "", avatar: null });
      toast(`${p.name}をこの端末に追加しました`);
      ctx.go(`#/pet/${p.localId}`);
    };
  });
}
