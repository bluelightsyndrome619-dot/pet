import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { num, computeStats, recordedFoodAndMedicineRows } from "../public/js/daily.js";
import { summaryFingerprint } from "../public/js/store.js";

test("clinical number parsing never coerces malformed text", () => {
  for (const value of ["4,2", "-4.2", "4.2.3", "4kg", ""]) assert.equal(num(value), null);
  for (const value of ["4.2", "４．２", " 4.2 "]) assert.equal(num(value), 4.2);
  assert.equal(num("0"), 0);
  assert.equal(computeStats([{ date: "2026-01-01", weight: "4,2" }], "2026-01-01", "2026-01-01", { species: "犬" }).weight, null);
});

test("sparse food and medication logs retain their latest recorded dates, not current status", async () => {
  const days = [
    { date: "2026-12-24", diary: "架空薬Aは中止、食事は変更した", supplements: [], foods: [] },
    { date: "2026-12-21", supplements: [{ name: "架空薬A", amount: "1単位" }], foods: [{ name: "架空食B", amount: "1単位" }] },
    { date: "2026-12-22", foods: [{ name: "架空食C", amount: "" }], supplements: [{ name: " ", amount: "" }] },
    { date: "2026-12-28", supplements: [{ name: "期間外", amount: "" }] },
  ];
  const stats = computeStats(days, "2026-12-21", "2026-12-27", { species: "猫" });
  assert.deepEqual(stats.lastRecordedSupplements, { date: "2026-12-21", items: ["架空薬A 1単位"] });
  assert.deepEqual(stats.lastRecordedFoods, { date: "2026-12-22", items: ["架空食C"] });
  assert.ok(!("currentSupplements" in stats) && !("currentFoods" in stats));
  const rows = recordedFoodAndMedicineRows(stats);
  assert.deepEqual(rows, [
    ["最後に記録したごはん", "2026年12月22日（火）：架空食C（現在の内容は要確認）"],
    ["最後に記録したサプリ・お薬", "2026年12月21日（月）：架空薬A 1単位（現在の服用状況は要確認）"],
  ]);
  const empty = computeStats(days, "2026-12-23", "2026-12-27", { species: "猫" });
  assert.equal(empty.lastRecordedSupplements, null);
  assert.equal(empty.lastRecordedFoods, null);
  assert.deepEqual(recordedFoodAndMedicineRows(empty), []);
  // Existing saved summaries generated with the old stats will be flagged stale.
  const { lastRecordedFoods, lastRecordedSupplements, ...sameStats } = stats;
  assert.notEqual(await summaryFingerprint({ stats }), await summaryFingerprint({ stats: { ...sameStats, currentFoods: lastRecordedFoods.items, currentSupplements: lastRecordedSupplements.items } }));
});

test("summary content fingerprint changes when a photo memo changes", async () => {
  const a = { days: [{ date: "2026-01-01", photo_memos: ["傷のメモA", "傷のメモB"] }] };
  const b = structuredClone(a);
  assert.equal(await summaryFingerprint(a), await summaryFingerprint(b));
  b.days[0].photo_memos[1] = "修正したメモB";
  assert.notEqual(await summaryFingerprint(a), await summaryFingerprint(b));
});

test("AI response with legacy review flags does not persist them", async () => {
  // An isolated temporary database, fake credentials, and a local fake AI response.
  // Never send the sample text to an external provider.
  const root = await mkdtemp(join(tmpdir(), "mkp-quality-"));
  const cwd = process.cwd();
  const previous = Object.fromEntries(["TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"].map(k => [k, process.env[k]]));
  delete process.env.TURSO_DATABASE_URL;
  delete process.env.TURSO_AUTH_TOKEN;
  process.chdir(root);
  process.env.ANTHROPIC_API_KEY = "local-test-only";
  const ai = await import("../lib/ai.js");
  const { db } = await import("../lib/db.js");
  const { saveFlags } = await import("../lib/feedback.js");
  const result = ai.demoVisit("架空の診療説明です。");
  result.review_flags = [{ category: "その他", term: "架空名", used_plain: "架空名", reason: "テスト", context: "架空の住所" }];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    assert.ok(!JSON.stringify(input.output_config.format).includes("review_flags"));
    const daily = input.system.includes("日々の記録のまとめアシスタント");
    if (daily) {
      assert.match(input.system, /以前の内容を現在も続いていると書きません/);
      assert.match(input.system, /空欄や無記録から継続・中止を判断せず/);
      assert.match(input.messages[0].content, /"lastRecordedSupplements":\{"date":"2026-12-21","items":\["架空薬A"\]\}/);
      assert.match(input.messages[0].content, /架空薬Aは中止/);
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: "msg_local", type: "message", role: "assistant", model: ai.MODEL,
      content: [{ type: "text", text: JSON.stringify(daily ? ai.demoDaily([]) : result) }], stop_reason: "end_turn", stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 20 } }));
  });
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:" + server.address().port;
    // Existing legacy records are intentionally preserved.
    await saveFlags(result.review_flags);
    const c = await db();
    const count = async () => Number((await c.execute("SELECT COUNT(*) AS n FROM review_flags")).rows[0].n);
    assert.equal(await count(), 1);
    const out = await ai.summarizeVisit({ transcript: "架空の診療説明です。薬は朝と夜に一錠ずつ服用します。", pet: { name: "テスト", species: "犬" } });
    assert.equal(out.result.review_flags, undefined);
    assert.equal(await count(), 1);
    assert.ok(out.result.family);
    const dailyDays = [
      { date: "2026-12-21", supplements: [{ name: "架空薬A" }] },
      { date: "2026-12-24", diary: "架空薬Aは中止" },
    ];
    const dailyStats = computeStats(dailyDays, "2026-12-21", "2026-12-27", { species: "猫" });
    const dailyOut = await ai.summarizeDaily({ pet: { name: "テスト", species: "猫" }, from: "2026-12-21", to: "2026-12-27", stats: dailyStats, days: dailyDays });
    assert.ok(dailyOut.result.food_supplements);
    assert.equal(await count(), 1);
  } finally {
    await new Promise(resolve => server.close(resolve));
    process.chdir(cwd);
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await rm(root, { recursive: true, force: true });
  }
});
