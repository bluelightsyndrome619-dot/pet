// 管理者（医師）用の画面
// - 利用者の状況（ダッシュボード）：登録者数・性別・年代・都道府県・ペットの数と課金の目安
// - 利用者の一覧：メールアドレスで探す・詳しく見る・ペットを有料扱いにする・仮のパスワード・止める・CSV
// - AI が言い換えに迷ったところを確認し、正しい言い換えを「用語辞書」に登録する
// - 合言葉（サーバーの ADMIN_PASSWORD）で開く。合言葉はこのタブの間だけ覚える（sessionStorage）
// - 辞書に登録した言い換えは、次からのまとめで AI に渡される

import { h, $, $$, toast, confirmDialog, openSheet } from "./ui.js";

const KEY = "mkp-admin-key";
let ctx;
export function initAdmin(context) {
  ctx = context;
}

const getKey = () => {
  try {
    return sessionStorage.getItem(KEY) || "";
  } catch {
    return "";
  }
};
const setKey = (v) => {
  try {
    if (v) sessionStorage.setItem(KEY, v);
    else sessionStorage.removeItem(KEY);
  } catch {
    /* 保存できなくても、この画面では使える */
  }
};

async function api(path, { method = "GET", body, key = getKey() } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { "X-Admin-Key": key, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
  } catch {
    throw new Error("サーバーにつながりませんでした。");
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) setKey("");
  if (!res.ok) {
    const err = new Error(data.error || "うまくいきませんでした。");
    err.status = res.status;
    throw err;
  }
  return data;
}

const CAT_ICON = { 言い換え: "💬", 聞き取り: "🎧", あいまい: "🔀", その他: "📝" };
const fmtTime = (s) => String(s || "").replace("T", " ").slice(0, 16);

export async function viewAdmin(query) {
  document.title = "管理者の確認 | MediKataru for pet";
  if (!getKey()) return paintLogin();
  let stats;
  try {
    stats = await api("/api/admin/stats");
  } catch (e) {
    return paintLogin(e.message);
  }
  const tab = ["dashboard", "users", "flags", "glossary", "stats", "done", "usage"].includes(query.get("tab")) ? query.get("tab") : "dashboard";
  const open = Object.values(stats.byModel).reduce((s, m) => s + (m.open || 0), 0);

  ctx.app.innerHTML = `
    ${ctx.back("#/settings", "設定にもどる")}
    <div class="page-head">
      <h1>管理者の確認</h1>
      <p class="muted small">未確認の報告 <b>${open}件</b> ・ 用語辞書 <b>${stats.glossary}語</b> ・ 今のAI <b>${h(stats.model || "")}</b></p>
      ${
        stats.mode === "file"
          ? `<p class="notice">⚠ 保存先がサーバーの中のファイルになっています。Render ではサーバーが入れ替わると消えるため、TURSO_DATABASE_URL と TURSO_AUTH_TOKEN を設定してください。</p>`
          : ""
      }
    </div>
    <div class="filter-chips no-print" role="group" aria-label="表示の切り替え">
      ${[
        ["dashboard", "利用者の状況"],
        ["users", "利用者の一覧"],
        ["flags", `未確認の報告（${open}）`],
        ["glossary", "用語辞書"],
        ["stats", "過去の報告集計"],
        ["usage", "AIの利用量"],
        ["done", "確認済み"],
      ]
        .map(([k, l]) => `<a class="chip-btn" href="#/admin?tab=${k}" aria-pressed="${k === tab}">${l}</a>`)
        .join("")}
    </div>
    <div id="admin-body"><p class="muted">読み込んでいます…</p></div>
    <button type="button" class="btn btn-ghost" id="admin-logout">管理者の画面を閉じる（合言葉を消す）</button>`;

  $("#admin-logout").onclick = () => {
    setKey("");
    ctx.go("#/settings");
  };
  try {
    if (tab === "dashboard") await paintDashboard();
    if (tab === "users") await (query.get("id") ? paintUser(query.get("id")) : paintUsers(query));
    if (tab === "flags") await paintFlags("open");
    if (tab === "done") await paintDone(query.get("status"));
    if (tab === "glossary") await paintGlossary();
    if (tab === "stats") paintStats(stats);
    if (tab === "usage") await paintUsage();
  } catch (e) {
    if (e.status === 401) return paintLogin(e.message);
    $("#admin-body").innerHTML = `<div class="alert alert-error" role="alert">${h(e.message)}</div>`;
  }
}

function paintLogin(message = "") {
  ctx.app.innerHTML = `
    ${ctx.back("#/settings", "設定にもどる")}
    <h1>管理者の確認</h1>
    <form class="card stack" id="admin-login">
      <p class="muted">利用者の状況と、用語辞書と過去の報告を確認する画面です。管理者の合言葉を入れてください。</p>
      <div>
        <label for="admin-key">合言葉</label>
        <input id="admin-key" type="password" autocomplete="current-password" required>
      </div>
      ${message ? `<div class="alert alert-error" role="alert">${h(message)}</div>` : ""}
      <button class="btn btn-primary btn-wide">開く</button>
    </form>`;
  $("#admin-login").onsubmit = async (e) => {
    e.preventDefault();
    const key = $("#admin-key").value.trim();
    try {
      await api("/api/admin/stats", { key });
      setKey(key);
      ctx.render();
    } catch (err) {
      paintLogin(err.message);
    }
  };
  $("#admin-key").focus();
}

function flagCard(f, { editable }) {
  const statusLabel = { fixed: "✓ 直して登録", approved: "✓ そのまま登録", dismissed: "問題なし" }[f.status] || "";
  return `
    <article class="card flag-card" data-id="${h(f.id)}">
      <p class="flag-meta">
        <span class="badge">${CAT_ICON[f.category] || "📝"} ${h(f.category)}</span>
        <span class="muted small">${h(fmtTime(f.created_at))}${f.species ? ` ・ ${h(f.species)}` : ""} ・ ${h(f.model)}</span>
        ${statusLabel ? `<span class="badge badge-soft">${statusLabel}</span>` : ""}
      </p>
      <dl class="flag-dl">
        <div><dt>迷った言葉</dt><dd class="flag-term">${h(f.term)}</dd></div>
        <div><dt>AIの言い換え</dt><dd>${f.used_plain ? h(f.used_plain) : `<span class="muted">（使っていない）</span>`}</dd></div>
        <div><dt>迷った理由</dt><dd>${h(f.reason)}</dd></div>
        ${f.context ? `<div><dt>前後の文</dt><dd class="flag-context">${h(f.context)}</dd></div>` : ""}
        ${f.admin_plain && f.status !== "dismissed" ? `<div><dt>登録した言い換え</dt><dd>${h(f.admin_plain)}</dd></div>` : ""}
      </dl>
      ${
        editable
          ? `<form class="flag-form stack-sm">
              <label>辞書に登録する用語<input name="term" value="${h(f.term)}" maxlength="80" required></label>
              <label>正しい言い換え <span class="hint">AIの言い換えでよければ、そのまま登録できます</span>
                <textarea name="plain" rows="2" maxlength="300" required>${h(f.used_plain)}</textarea></label>
              <label>メモ（任意） <span class="hint">AIには渡しません</span><input name="note" maxlength="300"></label>
              <div class="flag-actions">
                <button class="btn btn-primary" value="register">辞書に登録して完了</button>
                <button type="button" class="btn" data-dismiss="${h(f.id)}">問題なし（登録しない）</button>
              </div>
            </form>`
          : ""
      }
    </article>`;
}

async function paintFlags(status) {
  const { flags } = await api(`/api/admin/flags?status=${status}`);
  const body = $("#admin-body");
  if (!flags.length) {
    body.innerHTML = `<p class="notice">未確認の過去の報告はありません。プライバシー保護のため新しい報告の自動保存は停止しています。</p>`;
    return;
  }
  body.innerHTML = `<p class="muted small">過去の報告です。名前・住所などが残っている可能性があるため、個人情報を用語辞書に登録しないでください。新しい報告の自動保存は停止しています。</p>${flags.map((f) => flagCard(f, { editable: true })).join("")}`;
  const done = (card, msg) => {
    card.remove();
    toast(msg);
    if (!$(".flag-card")) body.innerHTML = `<p class="notice">未確認の報告はすべて確認しました。</p>`;
  };
  $$(".flag-form", body).forEach((form) => {
    const card = form.closest(".flag-card");
    form.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      try {
        const r = await api("/api/admin/flags/resolve", {
          method: "POST",
          body: { id: card.dataset.id, action: "register", term: fd.get("term"), plain: fd.get("plain"), note: fd.get("note") },
        });
        done(card, r.status === "fixed" ? "直した言い換えを辞書に登録しました" : "AIの言い換えを辞書に登録しました");
      } catch (err) {
        toast(err.message);
      }
    };
  });
  $$("[data-dismiss]", body).forEach((b) => {
    b.onclick = async () => {
      try {
        await api("/api/admin/flags/resolve", { method: "POST", body: { id: b.dataset.dismiss, action: "dismiss" } });
        done(b.closest(".flag-card"), "「問題なし」にしました");
      } catch (err) {
        toast(err.message);
      }
    };
  });
}

async function paintDone(statusParam) {
  const status = ["fixed", "approved", "dismissed"].includes(statusParam) ? statusParam : "fixed";
  const { flags } = await api(`/api/admin/flags?status=${status}`);
  $("#admin-body").innerHTML = `
    <div class="filter-chips" role="group" aria-label="確認済みの種類">
      ${[
        ["fixed", "直して登録"],
        ["approved", "そのまま登録"],
        ["dismissed", "問題なし"],
      ]
        .map(([k, l]) => `<a class="chip-btn" href="#/admin?tab=done&status=${k}" aria-pressed="${k === status}">${l}</a>`)
        .join("")}
    </div>
    ${flags.length ? flags.map((f) => flagCard(f, { editable: false })).join("") : `<p class="notice">まだありません。</p>`}`;
}

async function paintGlossary() {
  const { glossary } = await api("/api/admin/glossary");
  const body = $("#admin-body");
  body.innerHTML = `
    <form class="card stack-sm" id="gl-form">
      <h2 class="section-title"><span class="section-icon" aria-hidden="true">➕</span>言い換えを登録する</h2>
      <p class="muted small">同じ用語を登録すると上書きします。説明の中にこの用語が出てくると、AIはこの言い換えを使います。</p>
      <label>用語<input name="term" maxlength="80" required placeholder="例：膿皮症"></label>
      <label>言い換え<textarea name="plain" rows="2" maxlength="300" required placeholder="例：皮膚に細菌が増えて、赤いぶつぶつやかさぶたができる状態"></textarea></label>
      <label>メモ（任意）<input name="note" maxlength="300"></label>
      <button class="btn btn-primary">登録する</button>
    </form>
    ${
      glossary.length
        ? `<ul class="gl-list">${glossary
            .map(
              (g) => `<li class="gl-item ${Number(g.active) ? "" : "is-off"}">
                <div class="gl-text"><b>${h(g.term)}</b><span>${h(g.plain)}</span>${g.note ? `<small class="muted">${h(g.note)}</small>` : ""}</div>
                <div class="gl-actions">
                  <button type="button" class="btn btn-sm" data-edit="${h(g.term)}">直す</button>
                  <button type="button" class="btn btn-sm ${Number(g.active) ? "" : "btn-primary"}" data-toggle="${h(g.id)}" data-active="${Number(g.active) ? 0 : 1}">${Number(g.active) ? "使わない" : "使う"}</button>
                </div>
              </li>`,
            )
            .join("")}</ul>`
        : `<p class="notice">まだ登録はありません。</p>`
    }`;
  const form = $("#gl-form");
  form.onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    try {
      await api("/api/admin/glossary", { method: "POST", body: { term: fd.get("term"), plain: fd.get("plain"), note: fd.get("note") } });
      toast("登録しました");
      paintGlossary();
    } catch (err) {
      toast(err.message);
    }
  };
  $$("[data-edit]", body).forEach((b) => {
    b.onclick = () => {
      const g = glossary.find((x) => x.term === b.dataset.edit);
      form.term.value = g.term;
      form.plain.value = g.plain;
      form.note.value = g.note || "";
      form.scrollIntoView({ behavior: "smooth" });
      form.plain.focus();
    };
  });
  $$("[data-toggle]", body).forEach((b) => {
    b.onclick = async () => {
      const on = b.dataset.active === "1";
      if (!on && !(await confirmDialog({ title: "この言い換えを使わないようにしますか？", message: "辞書には残り、あとで「使う」にもどせます。", ok: "使わない" }))) return;
      try {
        await api("/api/admin/glossary/active", { method: "POST", body: { id: b.dataset.toggle, active: on } });
        paintGlossary();
      } catch (err) {
        toast(err.message);
      }
    };
  });
}

function paintStats(stats) {
  const rows = Object.entries(stats.byModel);
  $("#admin-body").innerHTML = rows.length
    ? `<p class="muted small">「直した割合」が高いほど、AIの報告が役に立っている（本当に直す必要があった）ことを示します。「問題なし」が多いモデルは、迷いすぎています。</p>
      ${rows
        .map(([m, c]) => {
          const total = c.open + c.fixed + c.approved + c.dismissed;
          const checked = c.fixed + c.approved + c.dismissed;
          const rate = checked ? `${Math.round((c.fixed / checked) * 100)}%` : "—";
          return `<section class="card stats-card">
            <h2 class="section-title">${h(m)}</h2>
            <p class="stats-rate"><span class="muted small">直した割合</span><b>${rate}</b><span class="muted small">（確認した ${checked}件のうち）</span></p>
            <ul class="kv-list">
              <li><span>報告</span><b>${total}件</b></li>
              <li><span>直して登録</span><b>${c.fixed}件</b></li>
              <li><span>そのまま登録</span><b>${c.approved}件</b></li>
              <li><span>問題なし</span><b>${c.dismissed}件</b></li>
              <li><span>未確認</span><b>${c.open}件</b></li>
            </ul>
          </section>`;
        })
        .join("")}`
    : `<p class="notice">まだ報告がありません。</p>`;
}

// AI の利用量：月ごとの回数と金額（目安）。利用者の画面には出さない
async function paintUsage() {
  const { usage, model } = await api("/api/admin/usage");
  const yen = (v) => (v === null || v === undefined ? "—" : `約${v < 10 ? v.toFixed(1) : Math.round(v).toLocaleString()}円`);
  if (!usage.length) {
    $("#admin-body").innerHTML = `<p class="notice">まだ記録がありません。AIでまとめると、ここに回数と金額が出ます（今のAI：${h(model)}）。</p>`;
    return;
  }
  const months = [...new Set(usage.map((u) => u.month))];
  $("#admin-body").innerHTML = `
    <p class="muted small">金額は、使ったトークン数と公開価格から計算した目安です（1ドル150円で換算）。正確な請求額は Anthropic の管理画面で確認してください。だれが使ったかは記録していません。</p>
    ${months
      .map((m) => {
        const rows = usage.filter((u) => u.month === m);
        const total = rows.reduce((a, u) => a + (u.yen || 0), 0);
        const count = rows.reduce((a, u) => a + u.count, 0);
        return `<section class="card stats-card">
          <h2 class="section-title">${m.replace("-", "年")}月</h2>
          <p class="stats-rate"><span class="muted small">合計</span><b>${yen(total)}</b><span class="muted small">（${count}回・1回あたり ${yen(count ? total / count : null)}）</span></p>
          <ul class="kv-list">${rows
            .map((u) => `<li><span>${h(u.kind)}<br><small>${h(u.model)}</small></span><b>${u.count}回・${yen(u.yen)}</b></li>`)
            .join("")}</ul>
        </section>`;
      })
      .join("")}`;
}

// ============================================================
// 利用者の状況（ダッシュボード）
// ============================================================

// サーバーの日時（UTC の "YYYY-MM-DD HH:MM:SS"）を日本の時刻で
const jst = (s) => {
  if (!s) return "—";
  const d = new Date(`${String(s).replace(" ", "T")}Z`);
  if (Number.isNaN(d.getTime())) return String(s);
  const t = new Date(d.getTime() + 9 * 3600_000).toISOString();
  return `${t.slice(0, 10).replaceAll("-", "/")} ${t.slice(11, 16)}`;
};
const jstDate = (s) => (s ? jst(s).slice(0, 10) : "—");
const pct = (n, total) => (total ? Math.round((n / total) * 100) : 0);
const num = (n) => Number(n || 0).toLocaleString();

function tile(label, value, sub = "") {
  return `<div class="stat-tile"><span class="stat-label">${h(label)}</span><b class="stat-value">${value}</b>${sub ? `<span class="stat-sub">${sub}</span>` : ""}</div>`;
}

/**
 * 数の比べ（横棒）。1つの系列なので色は1色で、数と割合は文字でも書く（色や長さだけで伝えない）
 * CSP のため style 属性は使わず、SVG の width で長さを表す
 */
function bars(entries, { unit = "人", total = null, max = null } = {}) {
  const rows = entries.filter(([, n]) => n !== undefined);
  if (!rows.length) return `<p class="muted">まだありません。</p>`;
  const sum = total ?? rows.reduce((s, [, n]) => s + n, 0);
  const top = max ?? Math.max(...rows.map(([, n]) => n), 1);
  return `<ul class="bar-list">${rows
    .map(
      ([label, n]) => `<li>
        <span class="bar-label">${h(label)}</span>
        <svg class="bar" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">
          <rect class="bar-track" width="100" height="10"/>
          <rect class="bar-fill" width="${top ? Math.max(n ? 1 : 0, (n / top) * 100).toFixed(1) : 0}" height="10"/>
        </svg>
        <span class="bar-value">${num(n)}${unit}<small>（${pct(n, sum)}%）</small></span>
      </li>`,
    )
    .join("")}</ul>`;
}

function card(title, body, note = "") {
  return `<section class="card stats-card"><h2 class="section-title">${h(title)}</h2>${note ? `<p class="muted small">${note}</p>` : ""}${body}</section>`;
}

// 直近12か月を、記録が無い月も 0 として並べる
function last12Months(rows) {
  const map = new Map(rows.map((r) => [r.month, r.count]));
  const out = [];
  const d = new Date(Date.now() + 9 * 3600_000);
  for (let i = 11; i >= 0; i--) {
    const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1));
    const key = x.toISOString().slice(0, 7);
    out.push([`${key.slice(0, 4)}年${Number(key.slice(5))}月`, map.get(key) || 0]);
  }
  return out;
}

async function paintDashboard() {
  const s = await api("/api/admin/users/stats");
  const u = s.users;
  const perUser = s.pets.perUser.reduce((acc, r) => acc + r.pets * r.users, 0);
  const avg = u.total ? (perUser / u.total).toFixed(2) : "—";
  const perUserEntries = [];
  for (const r of s.pets.perUser) {
    const label = r.pets >= 4 ? "4匹以上" : `${r.pets}匹`;
    const found = perUserEntries.find(([l]) => l === label);
    if (found) found[1] += r.users;
    else perUserEntries.push([label, r.users]);
  }
  const limit = s.billing.freeLimit;
  $("#admin-body").innerHTML = `
    <div class="stat-grid">
      ${tile("登録者数", `${num(u.total)}<small>人</small>`, u.suspended ? `うち停止中 ${num(u.suspended)}人` : "")}
      ${tile("今月の新規登録", `${num(u.newThisMonth)}<small>人</small>`, `直近7日 ${num(u.new7d)}人`)}
      ${tile("30日以内に使った人", `${num(u.active30d)}<small>人</small>`, `登録者の${pct(u.active30d, u.total)}% ・ 7日以内 ${num(u.active7d)}人`)}
      ${tile("登録中のペット", `${num(s.pets.active)}<small>匹</small>`, `1人あたり ${avg}匹`)}
      ${tile("有料のペット", `${num(s.pets.paid)}<small>匹</small>`, "管理者が付与したものを含む")}
      ${tile("外したペット", `${num(s.pets.archived)}<small>匹</small>`, "課金の数には入りません")}
    </div>

    ${card(
      "ペットごとの課金の目安",
      `<ul class="kv-list">
        <li><span>無料で使えるペットの数</span><b>${limit === null ? "無制限（課金はまだ始めていません）" : `1人 ${limit}匹まで`}</b></li>
        ${limit === null ? "" : `<li><span>無料の枠をこえているペット</span><b>${num(s.billing.overFree)}匹</b></li>`}
        <li><span>2匹目以降のペット（参考）</span><b>${num(s.billing.secondOrLater)}匹</b></li>
      </ul>`,
      "「2匹目以降」は、もし2匹目から有料にした場合に対象になるペットの数です。無料の数はサーバーの FREE_PETS_PER_ACCOUNT で決まります。",
    )}

    <div class="stats-columns">
      ${card("性別", bars(Object.entries(s.gender), { total: u.total }))}
      ${card("年代（5歳刻み）", bars(Object.entries(s.ages), { total: u.total }), "生まれた年から、今年なる年齢で数えています（誕生日の前後で1歳ずれることがあります）。")}
      ${card("1人あたりのペットの数", bars(perUserEntries, { total: u.total }))}
      ${card("ペットの種類", bars(Object.entries(s.pets.species), { unit: "匹", total: s.pets.active }))}
    </div>
    ${card("お住まいの都道府県", bars(Object.entries(s.prefectures), { total: u.total }), "人数の多い順です。")}
    ${card("月ごとの新規登録（直近12か月）", bars(last12Months(s.signups), { total: u.total }), "割合は、今の登録者数に対する割合です。")}
    ${card("月ごとのペットの登録（直近12か月）", bars(last12Months(s.pets.created), { unit: "匹" }))}
    <p class="muted small">登録者のメールアドレスなどは「利用者の一覧」で見られます。受診の記録・写真は端末の中だけにあり、ここには出ません。</p>`;
}

// ============================================================
// 利用者の一覧・詳しく
// ============================================================

const PREFS = [
  "北海道", "青森県", "岩手県", "宮城県", "秋田県", "山形県", "福島県", "茨城県", "栃木県", "群馬県", "埼玉県", "千葉県", "東京都", "神奈川県",
  "新潟県", "富山県", "石川県", "福井県", "山梨県", "長野県", "岐阜県", "静岡県", "愛知県", "三重県", "滋賀県", "京都府", "大阪府", "兵庫県",
  "奈良県", "和歌山県", "鳥取県", "島根県", "岡山県", "広島県", "山口県", "徳島県", "香川県", "愛媛県", "高知県", "福岡県", "佐賀県", "長崎県",
  "熊本県", "大分県", "宮崎県", "鹿児島県", "沖縄県", "海外",
];

async function paintUsers(query) {
  const q = query.get("q") || "";
  const pref = query.get("pref") || "";
  const offset = Math.max(0, Number(query.get("offset")) || 0);
  const params = new URLSearchParams({ q, prefecture: pref, offset: String(offset), limit: "50" });
  const r = await api(`/api/admin/users?${params}`);
  const link = (o) => `#/admin?${new URLSearchParams({ tab: "users", q, pref, offset: String(o) })}`;
  $("#admin-body").innerHTML = `
    <form class="card stack-sm" id="user-search" role="search">
      <div class="grid-2">
        <div><label for="us-q">メールアドレスで探す</label><input id="us-q" name="q" value="${h(q)}" maxlength="100" autocomplete="off"></div>
        <div><label for="us-pref">都道府県</label>
          <select id="us-pref" name="pref"><option value="">すべて</option>${PREFS.map((p) => `<option ${p === pref ? "selected" : ""}>${p}</option>`).join("")}</select></div>
      </div>
      <div class="flag-actions">
        <button class="btn btn-primary">探す</button>
        <button type="button" class="btn" id="users-csv">⬇ 全員をCSVで書き出す</button>
      </div>
    </form>
    <p class="muted small">${num(r.total)}人${r.total ? `のうち ${num(offset + 1)}〜${num(Math.min(offset + r.users.length, r.total))}人目（新しい順）` : ""}</p>
    ${
      r.users.length
        ? `<ul class="user-list">${r.users
            .map(
              (u) => `<li><a class="user-card" href="#/admin?tab=users&id=${encodeURIComponent(u.id)}">
                <span class="user-main"><b class="user-email">${h(u.email)}</b>
                  <span class="muted small">${h(u.gender)} ・ ${u.birthYear ? `${u.birthYear}年生まれ（${u.age}歳前後）` : "生年 —"} ・ ${h(u.prefecture)}</span></span>
                <span class="user-meta small">
                  <span>ペット ${u.pets}匹${u.paidPets ? `（有料 ${u.paidPets}）` : ""}</span>
                  <span class="muted">登録 ${jstDate(u.createdAt)} ・ 最後 ${jstDate(u.lastSeenAt)}</span>
                  ${u.status === "active" ? "" : `<span class="badge badge-warn">停止中</span>`}
                </span>
              </a></li>`,
            )
            .join("")}</ul>`
        : `<p class="notice">見つかりませんでした。</p>`
    }
    <div class="flag-actions">
      ${offset > 0 ? `<a class="btn" href="${link(Math.max(0, offset - r.limit))}">‹ 前の${r.limit}人</a>` : ""}
      ${offset + r.users.length < r.total ? `<a class="btn" href="${link(offset + r.limit)}">次の${r.limit}人 ›</a>` : ""}
    </div>`;

  $("#user-search").onsubmit = (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    ctx.go(`#/admin?${new URLSearchParams({ tab: "users", q: String(fd.get("q") || "").trim(), pref: String(fd.get("pref") || "") })}`);
  };
  $("#users-csv").onclick = downloadCsv;
}

async function downloadCsv() {
  try {
    const res = await fetch("/api/admin/users.csv", { headers: { "X-Admin-Key": getKey() }, cache: "no-store" });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "書き出せませんでした。");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(await res.blob());
    const d = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
    a.download = `medikataru-pet-users-${d}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast("書き出しました。個人情報が入っているので、取り扱いに注意してください");
  } catch (e) {
    toast(e.message || "書き出せませんでした。");
  }
}

const PLAN_LABEL = (p) => {
  if (p.status !== "active") return "アカウントから外した";
  if (p.paid) return p.billingStatus === "comped" ? "有料（管理者が付与）" : "有料（支払い中）";
  if (p.plan === "paid") return "有料（支払いが止まっている）";
  return p.usable ? "無料" : "無料の枠をこえている（まとめは使えない）";
};

async function paintUser(id) {
  const { user: u, pets } = await api(`/api/admin/users/detail?id=${encodeURIComponent(id)}`);
  $("#admin-body").innerHTML = `
    <a class="back-link" href="#/admin?tab=users">‹ 利用者の一覧にもどる</a>
    <section class="card stats-card">
      <h2 class="section-title user-email">${h(u.email)}</h2>
      <dl class="flag-dl">
        <div><dt>性別</dt><dd>${h(u.gender)}</dd></div>
        <div><dt>生まれた年</dt><dd>${u.birthYear ? `${u.birthYear}年（今年 ${u.age}歳になる）` : "—"}</dd></div>
        <div><dt>都道府県</dt><dd>${h(u.prefecture)}</dd></div>
        <div><dt>登録</dt><dd>${jst(u.createdAt)}</dd></div>
        <div><dt>最後のログイン</dt><dd>${jst(u.lastLoginAt)}（${u.loginCount}回）</dd></div>
        <div><dt>最後に使った</dt><dd>${jst(u.lastSeenAt)}</dd></div>
        <div><dt>状態</dt><dd>${u.status === "active" ? "利用中" : `<span class="badge badge-warn">停止中</span>`}</dd></div>
      </dl>
    </section>
    <section class="card stats-card">
      <h2 class="section-title">ペット（${pets.filter((p) => p.status === "active").length}匹）</h2>
      ${
        pets.length
          ? `<ul class="kv-list">${pets
              .map(
                (p) => `<li class="pet-row">
                  <span>${h(p.name)}（${h(p.species)}）<br><small>${PLAN_LABEL(p)} ・ 登録 ${jstDate(p.createdAt)}${p.archivedAt ? ` ・ 外した ${jstDate(p.archivedAt)}` : ""}</small></span>
                  ${
                    p.status === "active"
                      ? `<button type="button" class="btn btn-sm" data-plan="${h(p.id)}" data-to="${p.paid ? "free" : "paid"}">${p.paid ? "無料にもどす" : "有料扱いにする"}</button>`
                      : ""
                  }
                </li>`,
              )
              .join("")}</ul>`
          : `<p class="muted">まだありません。</p>`
      }
      <p class="muted small">「有料扱いにする」は、決済をつなぐ前の試用やおわびなどで、管理者が手で付与するためのものです。</p>
    </section>
    <section class="card stack-sm">
      <h2 class="section-title">アカウントの操作</h2>
      <button type="button" class="btn btn-wide" id="u-temp">仮のパスワードを発行する（パスワードを忘れた方へ）</button>
      <button type="button" class="btn btn-wide" id="u-status">${u.status === "active" ? "このアカウントを止める" : "このアカウントをもどす"}</button>
      <button type="button" class="btn btn-danger-ghost" id="u-delete">このアカウントを削除する</button>
    </section>`;

  $$("[data-plan]").forEach((b) => {
    b.onclick = async () => {
      try {
        await api("/api/admin/pets/plan", { method: "POST", body: { id: b.dataset.plan, plan: b.dataset.to } });
        toast(b.dataset.to === "paid" ? "有料扱いにしました" : "無料にもどしました");
        paintUser(id);
      } catch (e) {
        toast(e.message);
      }
    };
  });
  $("#u-temp").onclick = async () => {
    const ok = await confirmDialog({
      title: "仮のパスワードを発行しますか？",
      message: "今のパスワードは使えなくなり、すべての端末でログアウトします。ご本人であることを確かめてから発行してください。",
      ok: "発行する",
    });
    if (!ok) return;
    try {
      const r = await api("/api/admin/users/temp-password", { method: "POST", body: { id } });
      await openSheet(
        `<form method="dialog" class="sheet-body stack-sm">
          <h2 class="sheet-title">仮のパスワード</h2>
          <p class="temp-pw">${h(r.password)}</p>
          <p class="muted small">この画面を閉じると、もう表示できません。ご本人にお伝えし、ログイン後に「設定 → アカウント」で変えてもらってください。</p>
          <div class="sheet-actions"><button value="ok" class="btn btn-primary">閉じる</button></div>
        </form>`,
        { label: "仮のパスワード" },
      );
    } catch (e) {
      toast(e.message);
    }
  };
  $("#u-status").onclick = async () => {
    const stop = u.status === "active";
    if (stop && !(await confirmDialog({ title: "このアカウントを止めますか？", message: "すぐにログアウトされ、ログインできなくなります。あとでもどせます。", ok: "止める", danger: true }))) return;
    try {
      await api("/api/admin/users/status", { method: "POST", body: { id, status: stop ? "suspended" : "active" } });
      toast(stop ? "止めました" : "もどしました");
      paintUser(id);
    } catch (e) {
      toast(e.message);
    }
  };
  $("#u-delete").onclick = async () => {
    const ok = await confirmDialog({
      title: `${u.email} を削除しますか？`,
      message: "アカウントとペットの登録がサーバーから消え、元にもどせません（利用者の端末の記録は消えません）。",
      ok: "削除する",
      danger: true,
    });
    if (!ok) return;
    try {
      await api("/api/admin/users/delete", { method: "POST", body: { id } });
      toast("削除しました");
      ctx.go("#/admin?tab=users");
    } catch (e) {
      toast(e.message);
    }
  };
}
