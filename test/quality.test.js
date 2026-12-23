import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { num, computeStats } from "../public/js/daily.js";
import { summaryFingerprint } from "../public/js/store.js";

test("clinical number parsing never coerces malformed text", () => {
  for (const value of ["4,2", "-4.2", "4.2.3", "4kg", ""]) assert.equal(num(value), null);
  for (const value of ["4.2", "４．２", " 4.2 "]) assert.equal(num(value), 4.2);
  assert.equal(num("0"), 0);
  assert.equal(computeStats([{ date: "2026-01-01", weight: "4,2" }], "2026-01-01", "2026-01-01", { species: "犬" }).weight, null);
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
    assert.ok(!JSON.stringify(JSON.parse(body).output_config.format).includes("review_flags"));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: "msg_local", type: "message", role: "assistant", model: ai.MODEL,
      content: [{ type: "text", text: JSON.stringify(result) }], stop_reason: "end_turn", stop_sequence: null,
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
  } finally {
    await new Promise(resolve => server.close(resolve));
    process.chdir(cwd);
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await rm(root, { recursive: true, force: true });
  }
});
