// サーバーのデータベース（feedback.js と accounts.js で共有する）
//
// 保存先
// - TURSO_DATABASE_URL があれば Turso（クラウドのデータベース）。公開先（Render）ではこちら
// - なければ手元のファイル（./data/feedback.db）。開発用。Render ではサーバーが入れ替わると消える
//
// 表の作り方（CREATE TABLE IF NOT EXISTS）は各ファイルが addSchema で登録し、最初につなぐときにまとめて流す

import { createClient } from "@libsql/client";
import { mkdirSync } from "node:fs";

let client = null;
let ready = null;
const schema = [];

export const dbMode = () => (process.env.TURSO_DATABASE_URL?.trim() ? "turso" : "file");

function connect() {
  const url = process.env.TURSO_DATABASE_URL?.trim(); // 管理画面からのコピーで前後に空白が入りやすい
  if (url) return createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN?.trim() || undefined });
  mkdirSync("./data", { recursive: true });
  return createClient({ url: "file:./data/feedback.db" });
}

/** 表を登録する（何度流しても同じ結果になる文だけ） */
export function addSchema(statements) {
  schema.push(...statements);
  ready = null;
}

export async function db() {
  if (!client) client = connect();
  if (!ready) {
    ready = client.batch(schema, "write").catch((e) => {
      ready = null;
      throw e;
    });
  }
  await ready;
  return client;
}
