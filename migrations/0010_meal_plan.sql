-- 0010：周菜谱草稿独立于正式订单。已有库升级用本迁移，新库只跑 schema.sql。
CREATE TABLE IF NOT EXISTS plan_slot (
  id          TEXT PRIMARY KEY NOT NULL,
  kitchen_id  TEXT NOT NULL,
  date        TEXT NOT NULL,
  meal_type   INTEGER NOT NULL CHECK (meal_type IN (1, 2, 3, 4)),
  rev         INTEGER NOT NULL DEFAULT 1 CHECK (rev > 0),
  updated_by  TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_plan_slot_day ON plan_slot(kitchen_id, date, meal_type);

CREATE TABLE IF NOT EXISTS plan_item (
  id       INTEGER PRIMARY KEY,
  slot_id  TEXT NOT NULL REFERENCES plan_slot(id) ON DELETE CASCADE,
  dish_id  TEXT NOT NULL,
  qty      INTEGER NOT NULL CHECK (qty > 0),
  note     TEXT,
  options  TEXT,
  UNIQUE (slot_id, dish_id)
);
