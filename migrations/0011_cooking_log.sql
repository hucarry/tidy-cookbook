-- 0011：做菜记录、照片、厨房共享封面和自制菜谱。新库只跑 schema.sql。
-- 删除订单时保留做菜记录，删除记录时仍可保留封面或自制菜谱引用的照片。
CREATE TABLE IF NOT EXISTS cooking_log (
  id          TEXT PRIMARY KEY NOT NULL,
  kitchen_id  TEXT NOT NULL,
  author_id   TEXT NOT NULL,
  dish_id     TEXT,
  meal_id     TEXT REFERENCES meal(id) ON DELETE SET NULL,
  note        TEXT NOT NULL DEFAULT '',
  cooked_at   INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cooking_log_time ON cooking_log(kitchen_id, cooked_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_cooking_log_dish ON cooking_log(kitchen_id, dish_id, cooked_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_cooking_log_meal ON cooking_log(meal_id, kitchen_id);

-- 一张照片对应私有桶里的三档 WebP。宽高取 800 档，字节数为三档合计。
CREATE TABLE IF NOT EXISTS cooking_media (
  id             TEXT PRIMARY KEY NOT NULL,
  log_id         TEXT REFERENCES cooking_log(id) ON DELETE SET NULL,
  kitchen_id     TEXT NOT NULL,
  r2_key_prefix  TEXT NOT NULL UNIQUE,
  mime           TEXT NOT NULL CHECK (mime = 'image/webp'),
  width          INTEGER NOT NULL CHECK (width BETWEEN 1 AND 800),
  height         INTEGER NOT NULL CHECK (height BETWEEN 1 AND 800),
  size_bytes     INTEGER NOT NULL CHECK (size_bytes > 0),
  created_at     INTEGER NOT NULL,
  UNIQUE (kitchen_id, id)
);
CREATE INDEX IF NOT EXISTS idx_cooking_media_log ON cooking_media(log_id, kitchen_id, created_at);

CREATE TABLE IF NOT EXISTS dish_cover (
  kitchen_id  TEXT NOT NULL,
  dish_id     TEXT NOT NULL,
  media_id    TEXT NOT NULL,
  updated_by  TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (kitchen_id, dish_id),
  FOREIGN KEY (kitchen_id, media_id) REFERENCES cooking_media(kitchen_id, id)
);
CREATE INDEX IF NOT EXISTS idx_dish_cover_media ON dish_cover(kitchen_id, media_id);

CREATE TABLE IF NOT EXISTS custom_recipe (
  id                TEXT PRIMARY KEY NOT NULL,
  kitchen_id        TEXT NOT NULL,
  author_id         TEXT NOT NULL,
  title             TEXT NOT NULL,
  note              TEXT NOT NULL DEFAULT '',
  ingredients_json  TEXT NOT NULL DEFAULT '[]' CHECK (json_type(ingredients_json) = 'array'),
  steps_json        TEXT NOT NULL DEFAULT '[]' CHECK (json_type(steps_json) = 'array'),
  media_id          TEXT,
  source_log_id     TEXT REFERENCES cooking_log(id) ON DELETE SET NULL,
  created_at        INTEGER NOT NULL,
  FOREIGN KEY (kitchen_id, media_id) REFERENCES cooking_media(kitchen_id, id)
);
CREATE INDEX IF NOT EXISTS idx_custom_recipe_time ON custom_recipe(kitchen_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_custom_recipe_media ON custom_recipe(kitchen_id, media_id);
CREATE INDEX IF NOT EXISTS idx_custom_recipe_source ON custom_recipe(source_log_id);
