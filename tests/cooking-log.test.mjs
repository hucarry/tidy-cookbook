import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import sharp from "sharp";
import { RAW } from "../src/data/raw.ts";
import { PROTOCOL_VERSION } from "../src/lib/protocol.ts";
import * as auth from "../worker/auth.ts";
import { kitchen, load } from "./meal-test-utils.mjs";

const cooking = load("../worker/cooking-log.ts", { "../src/data/raw": { RAW }, "./auth": auth });
const worker = load("../worker/index.ts", {
  "./auth": auth, "./cooking-log": cooking, "./kitchen-do": {},
  "./meals": load("../worker/meals.ts", { "./auth": auth }),
}).default;
const logs = "cooking-logs";
const media = "cooking-media";
const covers = "dish-covers";
const recipes = "custom-recipes";
const sizes = [224, 512, 800];

// 三种真实静态 WebP：普通有损、无损、带透明通道的扩展格式。
const photos = await Promise.all(sizes.map((width) => sharp({
  create: { width, height: width * 3 / 4, channels: 4, background: { r: 68, g: 126, b: 52, alpha: width === 800 ? 0.5 : 1 } },
}).webp({ lossless: width === 512 }).toBuffer()));
const encoded = Object.fromEntries(sizes.map((size, i) => [size, photos[i].toString("base64")]));

function form(logId) {
  const data = new FormData();
  data.append("logId", logId);
  for (const [i, size] of sizes.entries()) data.append(String(size), new Blob([photos[i]], { type: "image/webp" }), "photo.webp");
  return data;
}

function setup(t) {
  const { DB, sql } = kitchen(t);
  sql.exec(`
    INSERT INTO kitchen VALUES ('second', '另一厨房', 1);
    INSERT INTO meal VALUES ('other-meal', 'second', 'other', 1, '2026-12-30', 1, 1, 1);
  `);
  // 使用临时内存会话，实际走 Worker 的 Cookie / Authorization、过期、角色与厨房解析。
  const sessions = new Map();
  for (const who of ["cook", "peer", "owner", "other", "expired"]) {
    const key = randomBytes(32).toString("hex");
    sessions.set(who, key);
    sql.prepare("INSERT INTO user VALUES (?, ?, ?, '', '', ?, ?, 1)")
      .run(who, who, who, who === "owner" || who === "other" ? "owner" : "guest", who === "other" ? "second" : "main");
    sql.prepare("INSERT INTO session VALUES (?, ?, ?, 1)").run(key, who, Date.now() + (who === "expired" ? -1 : 60000));
  }

  const objects = new Map();
  const bucket = {
    put: t.mock.fn(async (key, bytes, options) => {
      assert.equal(options.httpMetadata.contentType, "image/webp");
      objects.set(key, Buffer.from(bytes));
    }),
    get: t.mock.fn(async (key) => objects.has(key) ? { body: objects.get(key) } : null),
    delete: t.mock.fn(async (keys) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    }),
  };
  const env = { DB, COOKING_MEDIA: bucket };
  function request(path, method = "GET", data, who = "cook", extra = {}) {
    const headers = new Headers(extra);
    if (who === "peer") headers.set("Authorization", `Bearer ${sessions.get(who)}`);
    else if (who) headers.set("Cookie", `sid=${sessions.get(who)}`);
    let body = data;
    if (data !== undefined && !(data instanceof FormData) && typeof data !== "string") {
      body = JSON.stringify(data);
      headers.set("Content-Type", "application/json");
    }
    return worker.fetch(new Request("https://kitchen.test/api/" + path, { method, headers, body }), env);
  }
  async function api(path, method, body, who, expected = 200) {
    const response = await request(path, method, body, who);
    const result = await response.json();
    assert.equal(response.status, expected, `${method ?? "GET"} ${path}: ${result.error ?? response.status}`);
    if (expected !== 200) assert.equal(typeof result.error, "string");
    return result;
  }
  const create = async (data = { dishId: "20" }, who) => (await api(logs, "POST", data, who)).log;
  const upload = async (logId, who) => (await api(media, "POST", { logId, ...encoded }, who)).media;
  return { sql, env, bucket, objects, request, api, create, upload };
}

test("四组接口复用登录和同源检查，R2 未绑定时图片返回 503，文字仍可用", async (t) => {
  const { api, request, env, create } = setup(t);
  delete env.COOKING_MEDIA;
  for (const [path, method] of [[logs, "GET"], [media, "POST"], [media + "/x/224", "GET"], [covers, "PUT"], [recipes, "DELETE"]]) {
    await api(path, method, undefined, null, 401);
    await api(path, method, undefined, "expired", 401);
    assert.equal((await request(path, method, undefined, "cook", { Origin: "https://other.test" })).status, 403);
  }
  const log = await create({ note: " 试试新菜 " });
  assert.equal(log.note, "试试新菜");
  assert.equal(log.dishId, null);
  assert.equal(log.mealId, null);
  await api(media, "POST", form(log.id), "cook", 503);
  await api(media + "/x/224", "GET", undefined, "cook", 503);
  await api(logs, "PUT", {}, "cook", 405);
  assert.equal((await api(recipes, "POST", { title: "家常面" })).recipe.mediaId, null);
  await api(logs, "DELETE", { id: log.id });
});

test("原菜白名单和 v5 不变，订单归属、操作人和厨房只取自会话，列表稳定分页", async (t) => {
  const { api, create, sql } = setup(t);
  assert.equal(PROTOCOL_VERSION, 5);
  assert.equal(new Set(RAW.map(([id]) => id)).size, 130);
  for (const body of [{}, { dishId: "0" }, { dishId: "131" }, { dishId: "custom" }, { note: "字".repeat(2001) },
    { cookedAt: -1, note: "x" }, { note: "x", cookedAt: "y" }, [], "bad-json"]) {
    await api(logs, "POST", body, "cook", 400);
  }
  await api(logs, "POST", { mealId: "other-meal" }, "cook", 404);
  await api(logs, "POST", { mealId: "lunch" }, "other", 404);
  const first = await create({ dishId: 20, mealId: "lunch", kitchenId: "second", authorId: "owner", cookedAt: 100 });
  assert.equal(first.authorId, "cook");
  assert.equal(first.dishId, "20");
  await create({ mealId: "other-meal", dishId: "20" }, "other");
  const second = await create({ dishId: "20", cookedAt: 100 });
  const newest = await create({ dishId: "130", cookedAt: 200 }, "peer");
  const page = await api(logs + "?limit=2&kitchenId=second");
  assert.equal(page.hasMore, true);
  const next = await api(logs + "?limit=2&before=" + encodeURIComponent(page.nextCursor));
  assert.equal(next.nextCursor, null);
  assert.deepEqual([...page.logs, ...next.logs].map((log) => log.id), [newest.id, ...[first.id, second.id].sort().reverse()]);
  assert.deepEqual((await api(logs + "?dishId=20&mealId=lunch")).logs, [first]);
  assert.equal((await api(logs, "GET", undefined, "other")).logs.length, 1);
  for (const query of ["limit=-1", "limit=1.1", "before=bad", "dishId=131"]) {
    await api(logs + "?" + query, "GET", undefined, "cook", 400);
  }
  await api(logs, "DELETE", { id: first.id }, "other", 404);
  await api(logs, "DELETE", { id: first.id }, "peer", 403);
  sql.exec("DELETE FROM meal WHERE id = 'lunch'");
  assert.equal((await api(logs + "?dishId=20")).logs.find((l) => l.id === first.id).mealId, null);
  await api(logs + "?id=" + first.id, "DELETE", undefined, "owner");
  assert.equal((await api(logs)).logs.length, 2);
});

test("multipart 与 JSON 三档上传，按会话读取私有长缓存，响应不暴露桶内键", async (t) => {
  const { api, request, create, bucket, objects, sql } = setup(t);
  const log = await create();
  const a = (await api(media, "POST", form(log.id))).media;
  const b = (await api(media, "POST", {
    ...encoded, 224: "data:image/webp;base64," + encoded[224], logId: log.id, kitchenId: "second",
  }, "owner")).media;
  assert.equal(objects.size, 6);
  assert.equal(a.width, 800);
  assert.equal(a.height, 600);
  assert.equal(a.mime, "image/webp");
  assert.equal(a.sizeBytes, photos.reduce((sum, photo) => sum + photo.length, 0));
  assert.equal(a.logId, log.id);
  const [record] = (await api(logs, "GET", undefined, "peer")).logs;
  assert.deepEqual(record.media, [a, b].sort((x, y) => x.id < y.id ? -1 : 1));
  assert.doesNotMatch(JSON.stringify(record), /r2|prefix|cooking\//i);
  assert.deepEqual(sql.prepare("SELECT DISTINCT kitchen_id FROM cooking_media").all().map((r) => r.kitchen_id), ["main"]);
  await api(media + "/" + a.id + "/224", "GET", undefined, "other", 404);
  await api(media + "/" + a.id + "/1024", "GET", undefined, "cook", 404);
  assert.equal(bucket.get.mock.callCount(), 0);
  for (const [i, size] of sizes.entries()) {
    const response = await request(`${media}/${a.id}/${size}`, "GET", undefined, "peer");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "image/webp");
    assert.match(response.headers.get("Cache-Control"), /^private, max-age=31536000, immutable$/);
    assert.match(response.headers.get("Vary"), /Cookie, Authorization/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), photos[i]);
  }
  objects.clear();
  await api(media + "/" + a.id + "/800", "GET", undefined, "cook", 404);
});

test("上传拒绝越权、缺档、重复字段、伪造 MIME、畸形帧、超长边与超大文件，校验完成前不写桶", async (t) => {
  const { api, request, create, bucket, sql } = setup(t);
  const { id: logId } = await create();
  await api(media, "POST", form(logId), "peer", 403);
  await api(media, "POST", form(logId), "other", 404);
  const badMime = form(logId);
  badMime.set("224", new Blob([photos[0]], { type: "image/png" }), "foo.webp");
  const repeated = form(logId);
  repeated.append("800", "x");
  const missing = form(logId);
  missing.delete("512");
  const animated = Buffer.from(photos[2]);
  animated[20] |= 2;
  const mismatch = Buffer.from(photos[2]);
  mismatch[24] ^= 1;
  const corrupt = Buffer.from(photos[0]);
  corrupt[23] = 0;
  for (const body of [badMime, repeated, missing, { logId }, { ...encoded, logId, 512: "%%%%%" },
    { ...encoded, logId, 224: encoded[512] }, { ...encoded, logId, 224: Buffer.from("RIFFxxxxWEBP").toString("base64") },
    { ...encoded, logId, 512: photos[1].subarray(0, -1).toString("base64") },
    { ...encoded, logId, 800: animated.toString("base64") }, { ...encoded, logId, 800: mismatch.toString("base64") },
    { ...encoded, logId, 224: corrupt.toString("base64") }]) {
    await api(media, "POST", body, "cook", 400);
  }
  const oversized = form(logId);
  oversized.set("224", new Blob([new Uint8Array(256 * 1024 + 1)], { type: "image/webp" }), "large.webp");
  await api(media, "POST", oversized, "cook", 413);
  await api(media, "POST", { ...encoded, logId, 512: "A".repeat(800000) }, "cook", 413);
  await api(media, "POST", { ...encoded, logId, 800: "A".repeat(3 * 1024 * 1024) }, "cook", 413);
  await api(media, "POST", "wrong-type", "cook", 415);
  assert.equal((await request(media, "POST", form(logId), "cook", { "Content-Length": "3000000" })).status, 413);
  assert.equal(bucket.put.mock.callCount(), 0);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM cooking_media").get().n, 0);
});

test("厨房内共享和覆盖同一道菜的封面，撤销后恢复默认，不影响其他厨房和仍有记录的照片", async (t) => {
  const { api, create, upload, objects } = setup(t);
  const log = await create();
  const a = await upload(log.id);
  const b = await upload((await create()).id);
  const other = await upload((await create({ dishId: "20" }, "other")).id, "other");
  const cover = (photo) => ({ dishId: "20", mediaId: photo.id });
  await api(covers, "PUT", { ...cover(a), dishId: "131" }, "cook", 400);
  await api(covers, "PUT", cover(a), "other", 404);
  await api(covers, "PUT", cover(other), "peer", 404);
  await api(covers, "PUT", cover(other), "other");
  const saved = (await api(covers, "PUT", { ...cover(a), updatedBy: "other" }, "peer")).cover;
  assert.equal(saved.updatedBy, "peer");
  assert.deepEqual((await api(covers)).covers, [saved]);
  await api(logs, "DELETE", { id: log.id });
  assert.equal(objects.size, 9);
  const updated = (await api(covers, "PUT", cover(b))).cover;
  assert.deepEqual((await api(covers, "GET", undefined, "peer")).covers, [updated]);
  assert.equal(objects.size, 6);
  await api(covers, "DELETE", { dishId: "20" }, "peer");
  await api(covers + "?dishId=20", "DELETE");
  assert.deepEqual((await api(covers)).covers, []);
  assert.equal((await api(covers, "GET", undefined, "other")).covers[0].mediaId, other.id);
  assert.equal(objects.size, 6);
});

test("图文菜谱可独立展示，删记录仅删除孤儿，最后一处封面或菜谱引用释放时清掉三档图片", async (t) => {
  const { api, request, create, upload, objects, sql } = setup(t);
  const log = await create({ note: "新菜" });
  const photo = await upload(log.id);
  const spare = await upload(log.id);
  const data = {
    title: "  青菜面 ", note: "清爽", ingredients: ["青菜 一把", "面条 100g"], steps: ["煮面", "下青菜"],
    mediaId: photo.id, sourceLogId: log.id, authorId: "owner", kitchenId: "second",
  };
  for (const bad of [{ title: "" }, { title: "长".repeat(81) }, { ingredients: {} }, { steps: [1] },
    { steps: Array(101).fill("做") }, { ingredients: ["盐".repeat(501)] }]) {
    await api(recipes, "POST", { ...data, ...bad }, "cook", 400);
  }
  await api(recipes, "POST", { ...data, sourceLogId: null }, "other", 404);
  await api(recipes, "POST", { ...data, mediaId: null }, "other", 404);
  const { recipe } = await api(recipes, "POST", data, "peer");
  assert.equal(recipe.authorId, "peer");
  assert.equal(recipe.title, "青菜面");
  assert.deepEqual(recipe.ingredients, data.ingredients);
  assert.deepEqual(recipe.steps, data.steps);
  assert.deepEqual((await api(recipes)).recipes, [recipe]);
  assert.deepEqual((await api(recipes, "GET", undefined, "other")).recipes, []);
  await api(logs, "POST", { dishId: recipe.id }, "cook", 400);
  await api(covers, "PUT", { dishId: "20", mediaId: photo.id });
  await api(logs, "DELETE", { id: log.id });
  assert.equal(objects.size, 3);
  await api(media + "/" + spare.id + "/224", "GET", undefined, "cook", 404);
  assert.deepEqual((await api(recipes)).recipes, [{ ...recipe, sourceLogId: null }]);
  await api(recipes, "DELETE", { id: recipe.id }, "other", 404);
  await api(recipes, "DELETE", { id: recipe.id }, "cook", 403);
  await api(covers, "DELETE", { dishId: "20" });
  assert.equal((await request(media + "/" + photo.id + "/800")).status, 200);
  await api(recipes, "DELETE", { id: recipe.id }, "owner");
  assert.deepEqual((await api(recipes)).recipes, []);
  assert.equal(objects.size, 0);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM cooking_media").get().n, 0);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM dish_stat").get().n, 0);
});

test("菜谱整份更新需作者或主人，外厨图片更新失败时保留旧图，换图后回收已无引用的照片", async (t) => {
  const { api, create, upload, objects } = setup(t);
  const log = await create();
  const photo = await upload(log.id);
  const foreign = await upload((await create({ note: "新菜" }, "other")).id, "other");
  const { recipe } = await api(recipes, "POST", { title: "面", mediaId: photo.id, steps: ["煮面"] });
  await api(logs, "DELETE", { id: log.id });
  const edit = { id: recipe.id, title: "热汤面", ingredients: ["面条"], steps: ["煮面", "调味"] };
  await api(recipes, "POST", edit, "peer", 403);
  await api(recipes, "POST", edit, "other", 404);
  await api(recipes, "POST", { ...edit, mediaId: foreign.id }, "owner", 404);
  assert.deepEqual((await api(recipes)).recipes, [recipe]);
  assert.equal(objects.size, 6);
  const updated = (await api(recipes, "POST", edit, "owner")).recipe;
  assert.deepEqual(updated, { ...recipe, ...edit, mediaId: null });
  assert.deepEqual((await api(recipes)).recipes, [updated]);
  assert.equal(objects.size, 3);
  await api(recipes, "DELETE", { id: recipe.id });
  await api(recipes, "POST", edit, "owner", 404);
});

test("某一档写入失败或上传期间记录已删除，三档都回收，不发布照片", async (t) => {
  const { api, create, objects, bucket, sql } = setup(t);
  const { id: logId } = await create();
  bucket.put.mock.mockImplementation(async (key, bytes) => {
    if (key.endsWith("512.webp")) throw new Error("模拟写入失败");
    await new Promise((resolve) => setImmediate(resolve));
    objects.set(key, bytes);
  });
  await api(media, "POST", form(logId), "cook", 503);
  assert.equal(objects.size, 0);
  assert.deepEqual((await api(logs)).logs[0].media, []);
  bucket.put.mock.mockImplementation(async (key, bytes) => {
    objects.set(key, bytes);
    if (key.endsWith("800.webp")) sql.prepare("DELETE FROM cooking_log WHERE id = ?").run(logId);
  });
  await api(media, "POST", form(logId), "cook", 404);
  assert.equal(objects.size, 0);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM cooking_media").get().n, 0);
});

test("同一记录释放超过一批照片时，分批回收所有孤儿并保留共享封面", async (t) => {
  const { api, create, objects, bucket, sql } = setup(t);
  const { id: logId } = await create();
  const insert = sql.prepare("INSERT INTO cooking_media VALUES (?, ?, 'main', ?, 'image/webp', 800, 600, 300, 1)");
  for (let i = 0; i < 105; i++) {
    insert.run("id-" + i, logId, "p-" + i);
    for (const [j, size] of sizes.entries()) objects.set(`p-${i}/${size}.webp`, photos[j]);
  }
  await api(covers, "PUT", { dishId: "20", mediaId: "id-52" });
  await api(logs, "DELETE", { id: logId });
  assert.equal(bucket.delete.mock.callCount(), 3);
  assert.deepEqual([...objects.keys()], sizes.map((size) => `p-52/${size}.webp`));
  assert.deepEqual(sql.prepare("SELECT id FROM cooking_media").all().map((r) => r.id), ["id-52"]);
  await api(covers, "DELETE", { dishId: "20" });
  assert.equal(objects.size, 0);
});

test("清理失败后孤儿图片不可读、不能重新关联，定时重试只清理孤儿", async (t) => {
  const { api, env, create, upload, bucket, objects, sql } = setup(t);
  const log = await create();
  const photo = await upload(log.id);
  const live = await upload((await create()).id);
  t.mock.method(console, "warn", () => {});
  bucket.delete.mock.mockImplementationOnce(async () => { throw new Error("模拟删除失败"); });
  await api(logs, "DELETE", { id: log.id });
  assert.equal(objects.size, 6);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM cooking_media WHERE log_id IS NULL").get().n, 1);
  await api(media + "/" + photo.id + "/224", "GET", undefined, "cook", 404);
  await api(recipes, "POST", { title: "小菜", mediaId: photo.id }, "cook", 404);
  await api(covers, "PUT", { dishId: "20", mediaId: photo.id }, "cook", 404);
  sql.prepare("UPDATE cooking_media SET created_at = 0 WHERE id = ?").run(photo.id);
  await cooking.purgeOrphanMedia(env);
  assert.equal(objects.size, 3);
  assert.deepEqual(sql.prepare("SELECT id FROM cooking_media").all().map((m) => m.id), [live.id]);
  await cooking.purgeOrphanMedia(env);
  assert.equal(bucket.delete.mock.callCount(), 2);
});

test("尚未发布的临时图不可见，清理不会误删并发上传，中断且回滚失败的图仍可重试", async (t) => {
  const { api, env, create, bucket, objects, sql } = setup(t);
  const { id: logId } = await create();
  const other = await create();
  t.mock.method(console, "warn", () => {});
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  bucket.put.mock.mockImplementation(async (key, bytes) => {
    objects.set(key, bytes);
    if (!key.endsWith("800.webp")) return;
    started.resolve();
    return finish.promise;
  });
  bucket.delete.mock.mockImplementationOnce(async () => { throw new Error("模拟回滚失败"); });
  const uploading = api(media, "POST", form(logId), "cook", 503);
  await Promise.race([started.promise, uploading]);
  const pending = sql.prepare("SELECT id, log_id FROM cooking_media").get();
  assert.equal(pending.log_id, null);
  await api(media + "/" + pending.id + "/224", "GET", undefined, "cook", 404);
  await api(covers, "PUT", { mediaId: pending.id, dishId: "20" }, "cook", 404);
  await api(logs, "DELETE", { id: other.id });
  await cooking.purgeOrphanMedia(env);
  assert.equal(objects.size, 3);
  finish.reject(new Error("模拟上传中断"));
  await uploading;
  assert.equal(objects.size, 3);
  assert.deepEqual((await api(logs)).logs[0].media, []);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM cooking_media WHERE log_id IS NULL").get().n, 1);
  sql.exec("UPDATE cooking_media SET created_at = 0");
  await cooking.purgeOrphanMedia(env);
  assert.equal(objects.size, 0);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM cooking_media").get().n, 0);
});
