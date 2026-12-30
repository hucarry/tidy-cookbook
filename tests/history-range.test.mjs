import assert from "node:assert/strict";
import test from "node:test";
import * as jsx from "react/jsx-runtime";
import * as zustand from "zustand";
import * as time from "../src/lib/meal-time.ts";
import { date, kitchen, load } from "./meal-test-utils.mjs";

const ago = (days) => time.addDays(date, -days);
const page = (meals, nextCursor = null) => Response.json({ meals, nextCursor, hasMore: !!nextCursor });

function history(fetch) {
  const useCart = zustand.createStore(() => ({ today: date }));
  const useTabs = zustand.createStore(() => ({ activeTab: "history" }));
  const store = load("../src/lib/history-store.ts", {
    zustand, "./meal-time": time, "./store": { useCart }, "./tab-store": { useTabs },
    "./auth-store": { authHeaders: () => ({}) },
  }, { fetch });
  return { ...store, state: store.useHistory.getState, useCart, useTabs };
}

// 让真实的 store 请求走 Worker 和内存 SQLite，保留登录后的厨房筛选、排序、游标和明细拼装。
function setup(t) {
  const { DB, sql } = kitchen(t);
  const auth = {
    normalizeName: (name) => name ?? null,
    readToken: () => null,
    resolveSession: () => ({ kitchenId: "main" }),
  };
  const worker = load("../worker/index.ts", {
    "./auth": auth, "./kitchen-do": {}, "../src/lib/meal-time": time,
    "./meals": load("../worker/meals.ts", { "./auth": auth }),
  }).default;
  const fetch = t.mock.fn((path, init) => worker.fetch(new Request(new URL(path, "https://history.test"), init), { DB }));
  const insert = sql.prepare("INSERT INTO meal VALUES (?, ?, 'u', 1, ?, ?, 1, 1)");
  const add = (id, daysAgo, slot = 1, kitchenId = "main") => insert.run(id, kitchenId, ago(daysAgo), slot);
  return { ...history(fetch), fetch, add, sql, auth };
}

test("近 7/30/90 天含今天，按服务端餐饮日计算，跨年和闰日不多算一天", async (t) => {
  const { getSinceDate, useCart } = history();
  const { state, add } = setup(t);
  assert.equal(getSinceDate("all"), null);
  for (const n of [7, 30, 90]) assert.equal(getSinceDate(n + "d"), ago(n - 1));
  for (let i = 1; i <= 7; i++) add("day" + i, i);
  await state().ensureRange("7d");
  assert.deepEqual(state().cache["7d"].meals.map((m) => m.mealDate), [1, 2, 3, 4, 5, 6].map(ago));
  useCart.setState({ today: "2024-03-01" });
  assert.equal(getSinceDate("7d"), "2024-02-24");
  useCart.setState({ today: "2026-01-01" });
  assert.equal(getSinceDate("7d"), "2025-12-26");
});

test("复制一周只请求一次，含首尾日、同餐旧单、明细和点评，不混入其他厨房和今日快照", async (t) => {
  const { fetchHistoryRange, add, sql, fetch, state } = setup(t);
  add("older", 10);
  add("monday", 9);
  add("sunday-a", 3, 2);
  add("sunday-b", 3, 2);
  add("sunday-pm", 3, 3);
  add("other", 4, 1, "other");
  add("newer", 2);
  add("future", -1);
  sql.exec(`
    INSERT INTO meal_item VALUES ('monday', '1', 2, 'u');
    INSERT INTO meal_review VALUES ('monday', 'main', 5, '好吃', '[]', '{}', '', 'u', 1);
  `);
  const cache = state().cache;
  const week = await fetchHistoryRange(ago(9), ago(3));
  assert.deepEqual(week.map((m) => m.id), ["sunday-pm", "sunday-b", "sunday-a", "monday"]);
  assert.equal(week.at(-1).items[0].qty, 2);
  assert.equal(week.at(-1).review.rating, 5);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(fetch.mock.calls[0].arguments[1].credentials, "same-origin");
  assert.equal(state().cache, cache);
  assert.deepEqual(await fetchHistoryRange(date, ago(-1)), []);
  assert.deepEqual((await fetchHistoryRange(ago(2), ago(-1))).map((m) => m.id), ["newer"]);
});

test("直查要求登录、有效的闭区间和游标，最多 366 天", async (t) => {
  const { fetch, auth } = setup(t);
  const query = (params) => fetch("/api/history/range?" + new URLSearchParams(params));
  for (const params of [
    {}, { from: date }, { to: date }, { from: "2025-02-29", to: "2025-03-01" },
    { from: ago(1), to: "bad" }, { from: date, to: ago(1) }, { from: ago(366), to: date },
    { from: ago(1), to: date, before: "bad" },
  ]) assert.equal((await query(params)).status, 400);
  assert.equal((await query({ from: ago(365), to: date })).status, 200);
  auth.resolveSession = () => null;
  assert.equal((await query({ from: ago(1), to: date })).status, 401);
});

test("同一日超过 50 单时只在目标区间内按不透明游标续取，既不截断也不扫过新订单", async (t) => {
  const { add, fetch, fetchHistoryRange } = setup(t);
  const day = ago(1000);
  add("recent", 1);
  add("older", 1001);
  const ids = Array.from({ length: 55 }, (_, i) => "legacy|" + String(i).padStart(2, "0"));
  for (const id of ids) add(id, 1000);
  const meals = await fetchHistoryRange(day, day);
  assert.deepEqual(meals.map((m) => m.id), ids.reverse());
  assert.equal(fetch.mock.callCount(), 2);
  for (const [i, call] of fetch.mock.calls.entries()) {
    const url = new URL(call.arguments[0], "https://history.test");
    assert.equal(url.pathname, "/api/history/range");
    assert.equal(url.searchParams.get("from"), day);
    assert.equal(url.searchParams.get("to"), day);
    assert.equal(url.searchParams.get("before"), i ? day + "|1|legacy|05" : null);
  }
});

test("范围内续取失败或游标重复时拒绝整个结果，避免复制半周或无限请求", async (t) => {
  const fetch = t.mock.fn(async () => page([{ id: "one" }], "same"));
  const { fetchHistoryRange } = history(fetch);
  await assert.rejects(fetchHistoryRange(ago(7), ago(1)));
  assert.equal(fetch.mock.callCount(), 2);
  fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 503 }), 3);
  await assert.rejects(fetchHistoryRange(ago(7), ago(1)), /503/);
  assert.equal(fetch.mock.callCount(), 4);
});

function* elements(root) {
  if (Array.isArray(root)) {
    for (const child of root) yield* elements(child);
  } else if (root?.props) {
    yield root;
    yield* elements(root.props.children);
  }
}

// 使用真实的 HistoryView 和 HistoryTabPane 回调，只替代外层依赖和浏览器的滚动/触底事件。
function view(t, app, finishedToday = []) {
  const observe = t.mock.fn();
  const toast = t.mock.fn();
  const scrollTo = t.mock.fn();
  const card = { getBoundingClientRect: () => ({ top: 50 }), classList: { add() {}, remove() {} } };
  const pane = { scrollTop: 0, scrollTo, getBoundingClientRect: () => ({ top: 0 }), querySelector: () => card };
  const useHistory = Object.assign((select) => select(app.state()), app.useHistory);
  let effects = [];
  const { HistoryView } = load("../src/components/history-view.tsx", {
    react: {
      useState: (init) => [init, () => {}], useTransition: () => [false, () => {}],
      useRef: () => ({ current: { querySelector: () => pane } }),
      useEffect: (effect) => effects.push(effect),
    },
    "react/jsx-runtime": jsx, "motion/react": { AnimatePresence: "animate" }, sonner: { toast },
    "@/lib/history-store": { ...app, useHistory }, "@/lib/store": { useCart: app.useCart },
    "@/lib/use-meals": { useMealsSplit: () => ({ finishedToday }) },
    "@/lib/meal-time": time, "@/lib/ui": { ui: {} }, "@/lib/utils": { cn() {}, haptic() {} },
    "@/lib/auth-store": { useAuth() {}, canDelete: () => false },
    "@/lib/confirm-store": { useConfirm() {} }, "./cooking-heatmap": { CookingHeatmap: "heatmap" },
  }, {
    IntersectionObserver: class { observe = observe; },
    requestAnimationFrame: (run) => run(), setTimeout() {},
  });
  function render() {
    const tab = [...elements(HistoryView())].find((n) => n.props.rangeKey === app.state().range);
    effects = [];
    const nodes = [...elements(tab.type(tab.props))];
    for (const effect of effects) effect();
    return nodes;
  }
  return {
    render, observe, toast, scrollTo,
    jump: (day) => render().find((n) => n.type === "heatmap").props.onSelectDate(day),
    click: (name) => render().find((n) => n.type === "button" && n.props.children === name).props.onClick(),
    dates: () => render().map((n) => n.props["data-meal-date"]).filter(Boolean),
  };
}

test("翻页失败保留卡片和游标，暂停触底监听，按钮重试同一页并去重", async (t) => {
  const a = { id: "a", mealDate: ago(1) };
  const b = { id: "b", mealDate: ago(2) };
  const fetch = t.mock.fn(async () => page([a, b]));
  fetch.mock.mockImplementationOnce(async () => page([a], "cursor"));
  fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 503 }), 1);
  const app = history(fetch);
  const ui = view(t, app);
  await app.state().ensureRange("all");
  ui.render();
  assert.equal(ui.observe.mock.callCount(), 1);
  await app.state().loadMoreForRange("all");
  const failed = app.state().cache.all;
  assert.equal(failed.loadingMore, false);
  assert.equal(failed.nextCursor, "cursor");
  assert.equal(failed.hasMore, true);
  assert.equal(failed.error, null);
  assert.match(failed.moreError, /失败/);
  assert.deepEqual(ui.dates(), [ago(1)]);
  assert.ok(ui.render().some((n) => n.props.role === "alert"));
  assert.equal(ui.observe.mock.callCount(), 1);
  ui.click("重试");
  assert.equal(app.state().cache.all.moreError, null);
  await new Promise(setImmediate);
  assert.equal(fetch.mock.calls[1].arguments[0], fetch.mock.calls[2].arguments[0]);
  assert.match(fetch.mock.calls[2].arguments[0], /before=cursor/);
  assert.deepEqual(ui.dates(), [ago(1), ago(2)]);
  assert.equal(app.state().cache.all.hasMore, false);
});

test("日历跳转直查远期订单，今日只读快照，返回列表后原游标仍可继续翻页", async (t) => {
  const app = setup(t);
  for (let i = 1; i <= 16; i++) app.add("day" + i, i);
  app.add("far", 1500);
  const ui = view(t, app, [{ id: "breakfast", mealDate: date }]);
  await app.state().ensureRange("all");
  const first = app.state().cache.all;
  await ui.jump(date);
  await ui.jump(ago(1));
  assert.equal(app.fetch.mock.callCount(), 1);
  await ui.jump(ago(1500));
  assert.equal(ui.scrollTo.mock.callCount(), 3);
  assert.equal(app.fetch.mock.callCount(), 2);
  assert.equal(app.fetch.mock.calls[1].arguments[0], `/api/history/range?from=${ago(1500)}&to=${ago(1500)}`);
  assert.equal(app.state().cache.all, first);
  assert.deepEqual(ui.dates(), [ago(1500)]);
  assert.equal(app.state().day.meals[0].id, "far");
  ui.click("返回列表");
  assert.equal(app.state().day, null);
  assert.equal(app.state().cache.all, first);
  await app.state().loadMoreForRange("all");
  assert.deepEqual(ui.dates(), [date, ...Array.from({ length: 16 }, (_, i) => ago(i + 1)), ago(1500)]);
});

test("位于分页边界的日期需补齐当天，点评和删除同步到日历和普通列表", async (t) => {
  const app = setup(t);
  for (let i = 1; i <= 14; i++) app.add("day" + i, i);
  app.add("first", 15, 3);
  app.add("second", 15, 2);
  await app.state().ensureRange("all");
  await view(t, app).jump(ago(15));
  assert.deepEqual(app.state().day.meals.map((m) => m.id), ["first", "second"]);
  app.state().updateReview("first", { rating: 5 });
  assert.equal(app.state().day.meals[0].review.rating, 5);
  app.state().removeFromCache("first");
  assert.deepEqual(app.state().day.meals.map((m) => m.id), ["second"]);
  assert.equal(app.state().cache.all.meals.length, 14);
});

test("日历直查失败时只重试所选日期，区分空记录和今天还未过饭点", async (t) => {
  const fetch = t.mock.fn(async () => page([]));
  fetch.mock.mockImplementationOnce(async () => { throw new Error("offline"); });
  const app = history(fetch);
  const ui = view(t, app);
  await ui.jump(ago(5));
  const placeholder = () => ui.render().find((n) => n.type.name === "Placeholder").props;
  assert.match(placeholder().text, /失败/);
  assert.equal(ui.toast.mock.callCount(), 0);
  placeholder().retry();
  await new Promise(setImmediate);
  assert.equal(fetch.mock.calls[0].arguments[0], fetch.mock.calls[1].arguments[0]);
  assert.equal(placeholder().text, "这天没有订单");
  await ui.jump(date);
  assert.match(ui.toast.mock.calls[0].arguments[0], /备菜/);
  assert.equal(fetch.mock.callCount(), 2);
});

test("连点两个日期或离开订单页会取消直查，迟到的旧响应不会覆盖新选择", async (t) => {
  const slow = Promise.withResolvers();
  const fetch = t.mock.fn(async () => page([{ id: "new", mealDate: ago(1) }]));
  fetch.mock.mockImplementationOnce(() => slow.promise);
  const app = history(fetch);
  const ui = view(t, app);
  const old = ui.jump(ago(100));
  await ui.jump(ago(1));
  assert.equal(fetch.mock.calls[0].arguments[1].signal.aborted, true);
  slow.resolve(page([{ id: "old", mealDate: ago(100) }]));
  await old;
  assert.deepEqual(ui.dates(), [ago(1)]);
  assert.equal(ui.scrollTo.mock.callCount(), 1);
  const pending = ui.jump(ago(1));
  app.useTabs.setState({ activeTab: "prep" });
  await pending;
  assert.equal(app.state().day, null);
  assert.equal(ui.scrollTo.mock.callCount(), 1);
});

test("切日时作废还在途中的 7 天请求，旧页晚到也不能多显示一天", async (t) => {
  const old = Promise.withResolvers();
  const fetch = t.mock.fn(async () => page([{ id: "new", mealDate: ago(5) }]));
  fetch.mock.mockImplementationOnce(() => old.promise);
  const app = history(fetch);
  app.state().setRange("7d");
  app.useCart.setState({ today: ago(-1) });
  old.resolve(page([{ id: "old", mealDate: ago(6) }]));
  await new Promise(setImmediate);
  assert.equal(fetch.mock.callCount(), 2);
  assert.match(fetch.mock.calls[1].arguments[0], new RegExp("since=" + ago(5)));
  assert.deepEqual(app.state().cache["7d"].meals.map((m) => m.id), ["new"]);
});

test("切日后若刷新失败，保留仍在范围内的历史订单，已越界的旧餐不再展示", async (t) => {
  const fetch = t.mock.fn(async () => new Response(null, { status: 503 }));
  fetch.mock.mockImplementationOnce(async () => page([
    { id: "keep", mealDate: ago(5) }, { id: "drop", mealDate: ago(6) },
  ]));
  const app = history(fetch);
  app.state().setRange("7d");
  await new Promise(setImmediate);
  assert.equal(app.state().cache["7d"].meals.length, 2);
  app.useCart.setState({ today: ago(-1) });
  await new Promise(setImmediate);
  assert.match(app.state().cache["7d"].error, /失败/);
  assert.deepEqual(app.state().cache["7d"].meals.map((m) => m.id), ["keep"]);
});
