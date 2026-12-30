import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

function structure(db) {
  return {
    columns: db.prepare(`
      SELECT t.name AS tbl, c.name, c.type, c.pk, c."notnull" AS required, c.dflt_value
      FROM sqlite_schema t, pragma_table_info(t.name) c
      WHERE t.type = 'table' AND t.name NOT LIKE 'sqlite_%'
      ORDER BY t.name, c.name
    `).all(),
    indexes: db.prepare(`
      SELECT t.name AS tbl, i.name, i."unique", col.seqno, col.name AS field, col.desc
      FROM sqlite_schema t, pragma_index_list(t.name) i, pragma_index_xinfo(i.name) col
      WHERE t.type = 'table' AND col.key = 1
      ORDER BY t.name, i.name, col.seqno
    `).all(),
  };
}

// 新库只执行当前基线，绝不能在此库上重放历史迁移。
const fresh = new DatabaseSync(":memory:");
fresh.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
assert.ok(fresh.prepare("SELECT 1 FROM kitchen WHERE id = 'main'").get());
const expected = structure(fresh);
fresh.close();
console.log("Fresh database: schema.sql OK");

// 独立的旧库快照来自 4b6c95e:schema.sql（0001 之前），不依赖 CI 的 Git 历史。
const legacy = new DatabaseSync(":memory:");
legacy.exec(`
  CREATE TABLE kitchen (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE user (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL,
    pw_hash TEXT NOT NULL, pw_salt TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('owner','guest')),
    kitchen_id TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE session (token TEXT PRIMARY KEY, user_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
  CREATE INDEX idx_session_user ON session(user_id);
  CREATE TABLE cart_item (kitchen_id TEXT NOT NULL, dish_id TEXT NOT NULL, qty INTEGER NOT NULL,
    added_by TEXT NOT NULL, added_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (kitchen_id, dish_id));
  CREATE TABLE cart_state (kitchen_id TEXT PRIMARY KEY, locked INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
  CREATE TABLE meal (id TEXT PRIMARY KEY, kitchen_id TEXT NOT NULL,
    ordered_by TEXT NOT NULL, ordered_at INTEGER NOT NULL);
  CREATE TABLE meal_item (meal_id TEXT NOT NULL, dish_id TEXT NOT NULL,
    qty INTEGER NOT NULL, PRIMARY KEY (meal_id, dish_id));
  CREATE INDEX idx_meal_kitchen ON meal(kitchen_id, ordered_at DESC);

  INSERT INTO kitchen VALUES ('main', '我家厨房', 0);
  INSERT INTO cart_state VALUES ('main', 0, 0);
  INSERT INTO cart_item VALUES ('main', 'ke-le-ji-chi', 1, 'u', 0, 0);
  INSERT INTO meal VALUES ('m', 'main', 'u', 1704142800000); -- 2024-01-01 21:00 UTC
  INSERT INTO meal_item VALUES ('m', 'ke-le-ji-chi', 2);
`);
const dir = new URL("../migrations/", import.meta.url);
const migrations = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
for (const name of migrations) {
  console.log(`Legacy database: applying ${name}`);
  legacy.exec(readFileSync(new URL(name, dir), "utf8"));
}

// 0006 用 ALTER TABLE 加列，保留了与新库不同的可空性和 rev 默认值。
for (const column of expected.columns) {
  if (column.tbl !== "meal") continue;
  if (["meal_date", "slot", "updated_at"].includes(column.name)) {
    assert.equal(column.required, 1);
    column.required = 0;
  }
  if (column.name === "rev") {
    assert.equal(column.dflt_value, "1");
    column.dflt_value = "0";
  }
}
assert.deepEqual(structure(legacy), expected);

// 验证 0003 的数字菜品 ID、0005 的累计统计和 0006 的餐饮日回填。
const cart = legacy.prepare("SELECT dish_id, qty FROM cart_item WHERE kitchen_id = 'main'").get();
assert.deepEqual({ ...cart }, { dish_id: "20", qty: 1 });
const order = legacy.prepare(`
  SELECT m.meal_date, m.slot, m.rev, m.updated_at, i.dish_id, i.qty, i.added_by, s.order_count
  FROM meal m JOIN meal_item i ON i.meal_id = m.id
  LEFT JOIN dish_stat s ON s.kitchen_id = m.kitchen_id AND s.dish_id = i.dish_id
  WHERE m.id = 'm' AND m.kitchen_id = 'main'
`).get();
assert.deepEqual({ ...order }, {
  meal_date: "2024-01-02", slot: 3, rev: 0, updated_at: 1704142800000,
  dish_id: "20", qty: 2, added_by: null, order_count: 2,
});
legacy.close();
console.log(`Legacy database: ${migrations.length} migrations, schema and data backfills OK`);
