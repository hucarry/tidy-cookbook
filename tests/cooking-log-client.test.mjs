import assert from "node:assert/strict";
import test from "node:test";
import * as zustand from "zustand";
import * as compress from "../src/lib/image-compress.ts";
import { load } from "./meal-test-utils.mjs";

const blob = (length = 16, type = "image/webp") => new Blob([new Uint8Array(length)], { type });
const source = blob(100, "image/jpeg");

function encoder(overrides = {}) {
  const sizes = [];
  let closed = 0;
  const canvas = {
    getContext: () => ({ drawImage: (_, x, y, w, h) => sizes.push([w, h]) }),
    toBlob: (done, mime) => done(blob(100, mime)),
    ...overrides.canvas,
  };
  const { compressCookingImage } = load("../src/lib/image-compress.ts", {}, {
    document: { createElement: () => canvas },
    createImageBitmap: async (file, options) => {
      assert.equal(file, source);
      assert.equal(options.imageOrientation, "from-image");
      return { width: 1500, height: 2000, close() { closed++; } };
    },
    ...overrides.globals,
  });
  return { compressCookingImage, sizes, closed: () => closed, canvas };
}

test("照片按长边重绘三档，超限降质，释放原图和画布", async () => {
  const attempts = [];
  const { compressCookingImage, sizes, closed, canvas } = encoder({
    canvas: { toBlob(done, mime, quality) {
      attempts.push(quality);
      done(blob(attempts.length === 1 ? 256 * 1024 + 1 : 256, mime));
    } },
  });
  const photo = await compressCookingImage(source);
  assert.deepEqual(sizes, [[168, 224], [384, 512], [600, 800]]);
  assert.equal(attempts.length, 4);
  assert.ok(attempts[1] < attempts[0]);
  for (const size of [224, 512, 800]) {
    assert.equal(photo[size].type, "image/webp");
    assert.notEqual(photo[size], source);
  }
  assert.equal(closed(), 1);
  assert.equal(canvas.width, 0);
  assert.equal(canvas.height, 0);
});

test("兼容 img 解码和旧画布，保留小图原尺寸，成功和失败均回收临时地址", async () => {
  let fail = false;
  const released = [];
  const { compressCookingImage, sizes } = encoder({
    globals: {
      createImageBitmap: async () => { throw new Error(); },
      Image: class {
        naturalWidth = 80;
        naturalHeight = 60;
        set src(value) { if (fail) this.onerror(); else this.onload(); }
      },
      URL: { createObjectURL: () => "blob:local", revokeObjectURL: (url) => released.push(url) },
    },
    canvas: { toBlob: undefined, toDataURL: () => "data:image/webp;base64,QUJD" },
  });
  const photo = await compressCookingImage(source);
  assert.deepEqual(sizes, [[80, 60], [80, 60], [80, 60]]);
  assert.equal(photo[224].size, 3);
  fail = true;
  await assert.rejects(compressCookingImage(source), /读不到/);
  assert.deepEqual(released, ["blob:local", "blob:local"]);
});

test("拒绝非照片、过大输入、伪 WebP、空输出和超限输出，不回退上传原图", async () => {
  const { compressCookingImage } = encoder();
  await assert.rejects(compressCookingImage(blob(0)), /有效/);
  await assert.rejects(compressCookingImage(blob(1, "image/svg+xml")), /有效/);
  await assert.rejects(compressCookingImage({ size: 26 * 1024 * 1024, type: "image/png" }), /25 MB/);
  for (const result of [null, blob(0), blob(16, "image/png"), blob(1024 * 1024 + 1)]) {
    const run = encoder({ canvas: { toBlob: (done) => done(result) } });
    await assert.rejects(run.compressCookingImage(source), /WebP|过大/);
    assert.equal(run.closed(), 1);
  }
});

const json = (data, status = 200) => Response.json(data, { status });
const log = (id, dishId = "1") => ({ id, dishId, note: "", media: [], mealId: null });
const page = (ids, nextCursor = null) => json({ logs: ids.map((id) => log(id)), nextCursor, hasMore: !!nextCursor });
const tick = () => new Promise((resolve) => setImmediate(resolve));

function client(respond) {
  const calls = [];
  const useAuth = zustand.create(() => ({ me: { id: "a", kitchenId: "k" } }));
  const useTabs = zustand.create(() => ({ activeTab: "menu" }));
  const document = new EventTarget();
  document.visibilityState = "visible";
  const store = load("../src/lib/cooking-log-store.ts", {
    zustand, "./auth-store": { authHeaders: (fields) => new Headers(fields), useAuth },
    "./tab-store": { useTabs }, "./image-compress": compress,
  }, {
    document,
    fetch(path, init) {
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.cache, "no-store");
      assert.ok(init.headers instanceof Headers);
      calls.push({ path, ...init });
      return respond(path, init);
    },
  });
  return { ...store, useAuth, useTabs, document, calls, state: store.useCookingLogs.getState };
}

test("分页保留不透明游标，按 ID 去重，尾页停拉，失败后可重试，按菜和订单分开缓存", async () => {
  const cursor = "x+y/=?&";
  const responses = [page(["a", "b"], cursor), page(["b"], cursor), page(["b", "c"]), page(["d"])];
  const { calls, state, logKey } = client(() => responses.shift());
  const filter = { dishId: "1", mealId: "order" };
  const current = () => state().pages[logKey(filter)];
  await state().loadLogs(filter);
  await state().loadLogs(filter, true);
  assert.match(current().moreError, /失败/);
  assert.equal(current().nextCursor, cursor);
  await state().loadLogs(filter, true);
  await state().loadLogs(filter, true);
  assert.equal(calls.length, 3);
  const params = new URL(calls[1].path, "https://example.invalid").searchParams;
  assert.equal(params.get("dishId"), "1");
  assert.equal(params.get("mealId"), "order");
  assert.equal(params.get("before"), cursor);
  await state().loadLogs();
  assert.deepEqual(current().logs.map((l) => l.id), ["a", "b", "c"]);
  assert.equal(state().pages[""].logs[0].id, "d");
});

test("旧翻页不覆盖新首页，失败删除不移除，删除期间在途的响应不复活记录", async () => {
  const slow = Promise.withResolvers();
  const older = Promise.withResolvers();
  const responses = [page(["a"], "next"), slow.promise, page(["b"]), json({ error: "无权删除" }, 403),
    older.promise, json({ ok: true }), page([])];
  const { state } = client(() => responses.shift());
  await state().loadLogs();
  const loading = state().loadLogs({}, true);
  await state().loadLogs();
  slow.resolve(page(["a", "c"]));
  await loading;
  await assert.rejects(state().deleteLog("b"), /无权/);
  assert.deepEqual(state().pages[""].logs.map((l) => l.id), ["b"]);
  const refresh = state().loadLogs();
  await state().deleteLog("b");
  older.resolve(page(["b"]));
  await refresh;
  assert.deepEqual(state().pages[""].logs, []);
});

test("分步保存与删除，表单只传三档压缩图，删除记录不连带清除共享封面或独立菜谱", async () => {
  const media = { id: "photo", logId: "a" };
  const cover = { dishId: "1", mediaId: media.id };
  const draft = { title: "自家做法", note: "", ingredients: ["盐 少许"], steps: ["翻炒"], mediaId: media.id, sourceLogId: "a" };
  const recipe = { ...draft, id: "r" };
  const responses = [
    page([]), page([]), json({ ok: true, log: log("a") }), json({ error: "未配置" }, 503),
    json({ ok: true, media }), json({ ok: true, cover }), json({ ok: true, recipe }),
    json({ ok: true }), json({ ok: true }), json({ ok: true }),
  ];
  const { state, calls } = client(() => responses.shift());
  await state().loadLogs();
  await state().loadLogs({ dishId: "2" });
  await state().createLog({ dishId: "1" });
  assert.equal(state().pages["dishId=2"].logs.length, 0);
  const photo = { 224: blob(), 512: blob(), 800: blob() };
  await assert.rejects(state().uploadPhoto("a", { ...photo, 512: blob(513 * 1024) }), /过大/);
  await assert.rejects(state().uploadPhoto("a", photo), /照片服务/);
  assert.equal(state().pages[""].logs[0].media.length, 0);
  await state().uploadPhoto("a", photo);
  const upload = calls[4];
  assert.equal(upload.path, "/api/cooking-media");
  assert.equal(upload.headers.has("Content-Type"), false);
  assert.deepEqual([...upload.body.keys()], ["logId", "224", "512", "800"]);
  assert.equal(upload.body.get("logId"), "a");
  for (const size of compress.PHOTO_SIZES) assert.equal(upload.body.get(String(size)).name, `${size}.webp`);
  assert.deepEqual(state().pages[""].logs[0].media, [media]);
  await state().setCover("1", media.id);
  await state().createRecipe(draft);
  assert.deepEqual(JSON.parse(calls[5].body), cover);
  assert.equal(calls[5].method, "PUT");
  assert.deepEqual(JSON.parse(calls[6].body), draft);
  await state().deleteLog("a");
  assert.deepEqual(state().covers["1"], cover);
  assert.deepEqual(state().recipes, [recipe]);
  await state().clearCover("1");
  await state().deleteRecipe("r");
  assert.deepEqual(state().covers, {});
  assert.deepEqual(state().recipes, []);
  assert.deepEqual(calls.slice(-3).map((c) => [c.path, c.method, JSON.parse(c.body)]), [
    ["/api/cooking-logs", "DELETE", { id: "a" }],
    ["/api/dish-covers", "DELETE", { dishId: "1" }],
    ["/api/custom-recipes", "DELETE", { id: "r" }],
  ]);
});

test("封面映射覆盖三档，切回刷新，注销清空，前一厨房的旧请求不能写到新厨房", async () => {
  const latest = Promise.withResolvers();
  const responses = [
    json({ covers: [{ dishId: "1", mediaId: "m" }] }), json({ covers: [] }),
    json({ covers: [{ dishId: "2", mediaId: "b" }] }), latest.promise,
    json({ covers: [] }), json({ recipes: [] }),
  ];
  const { state, useAuth, useTabs, document, connectCookingLogs, calls } = client(() => responses.shift());
  let map;
  const stop = connectCookingLogs({
    setDishCoverMap: (data) => { map = data; }, clearDishCoverMap: () => { map = {}; },
  });
  await tick();
  assert.deepEqual(map["1"], {
    thumb: "/api/cooking-media/m/224", card: "/api/cooking-media/m/512", detail: "/api/cooking-media/m/800",
  });
  useTabs.setState({ activeTab: "history" });
  await tick();
  assert.deepEqual(map, {});
  document.dispatchEvent(new Event("visibilitychange"));
  await tick();
  assert.equal(map["2"].thumb, "/api/cooking-media/b/224");
  const read = state().loadRecipes();
  useAuth.setState({ me: { id: "a", kitchenId: "other" } });
  assert.deepEqual(map, {});
  await state().loadRecipes();
  latest.resolve(json({ recipes: [{ id: "old" }] }));
  await read;
  assert.deepEqual(state().recipes, []);
  useAuth.setState({ me: null });
  stop();
  useTabs.setState({ activeTab: "cart" });
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(calls.length, 6);
});
