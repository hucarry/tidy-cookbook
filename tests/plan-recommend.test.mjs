import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// 与 shopping.test.mjs 一样，直接加载生产菜库和无后缀的 TS 模块。
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (["../data/dishes", "./raw", "./ingredients", "./meal-time"].includes(specifier)) {
      return nextResolve(specifier + ".ts", context);
    }
    const resolved = nextResolve(specifier, context);
    return specifier.endsWith(".json") ? { ...resolved, importAttributes: { type: "json" } } : resolved;
  },
});
const { recommendEmptySlots, replacePlanSuggestion } = await import("../src/lib/plan-recommend.ts");
const { dishes, getDish } = await import("../src/data/dishes.ts");
hooks.deregister();

const today = "2026-12-30"; // 周三
const at = (time) => Date.parse(today + "T" + time + ":00+08:00");
const input = { today, now: at("10:00"), existingMeals: [], planSlots: [] };
const line = (id) => ({ dishId: String(id), qty: 1 });
const order = (mealDate, slot, ...ids) => ({ mealDate, slot, items: ids.map(line) });
const plan = (date, slot, ...ids) => ({ date, slot, items: ids.map(line) });
const key = ({ date, slot }) => date + ":" + slot;
const ids = (suggestions) => suggestions.flatMap((s) => s.items.map((i) => i.dishId));
const menu = (...ids) => ids.map((id) => getDish(String(id)));
const first = (params) => recommendEmptySlots({ ...input, ...params })[0];
const five = { avg: 5, n: 1 };

test("常用餐次按日期排列，跨年只给本周剩余晚餐和周末午餐", () => {
  assert.deepEqual(recommendEmptySlots(input).map(key), [
    "2026-12-30:3", "2026-12-31:3", "2027-01-01:3", "2027-01-02:2",
    "2027-01-02:3", "2027-01-03:2", "2027-01-03:3",
  ]);
});

test("指定餐次全部被占用时不另选其他餐次", () => {
  const options = { ...input, filter: 2 };
  const lunches = recommendEmptySlots(options);
  assert.equal(lunches.length, 5);
  assert.ok(lunches.every((s) => s.slot === 2));
  assert.deepEqual(recommendEmptySlots({ ...options, planSlots: lunches }), []);
});

test("同餐多单、草稿、已下架菜都占位，别的餐次仍可推荐，已排的菜不重复选", () => {
  const result = recommendEmptySlots({
    ...input, filter: "all",
    existingMeals: [order(today, 2, 1), order(today, 2, 2), order("2026-12-31", 4, "missing")],
    planSlots: [plan(today, 4, 3), plan("2026-12-31", 2, 51)],
    ratings: { 1: five, 2: five, 3: five, 51: five },
  });
  assert.deepEqual(result.slice(0, 4).map(key), [
    "2026-12-30:3", "2026-12-31:1", "2026-12-31:3", "2027-01-01:1",
  ]);
  assert.equal(result.length, 15);
  assert.equal(new Set(result.map(key)).size, result.length);
  assert.ok(ids(result).every((id) => !["1", "2", "3", "51"].includes(id)));
});

test("餐次筛选使用北京时间的饭点，跨午夜保留当天宵夜", () => {
  for (const [time, slots] of [["09:59", [1, 2, 3, 4]], ["10:00", [2, 3, 4]], ["14:00", [3, 4]], ["21:00", [4]]]) {
    const list = recommendEmptySlots({ ...input, now: at(time), filter: "all" });
    assert.deepEqual(list.filter((s) => s.date === today).map((s) => s.slot), slots);
  }
  const late = { ...input, now: Date.parse("2026-12-31T03:59:00+08:00") };
  assert.equal(first({ ...late, filter: 4 }).date, today);
  assert.equal(first({ ...late, filter: 3 }).date, "2026-12-31");
  assert.deepEqual(recommendEmptySlots({ ...input, today: "" }), []);
});

test("空历史、空评分时下周 28 餐都有在架菜，餐内和餐间去重，正餐一荤一素", () => {
  const options = { ...input, week: 1, filter: "all" };
  const result = recommendEmptySlots(options);
  assert.deepEqual(result, recommendEmptySlots({ ...options, history: [], ratings: {} }));
  assert.equal(result.length, 28);
  assert.equal(key(result[0]), "2027-01-04:1");
  assert.equal(key(result.at(-1)), "2027-01-10:4");
  assert.equal(new Set(ids(result)).size, 42);
  for (const row of result) {
    const categories = row.items.map(({ dishId }) => getDish(dishId).category);
    if (row.slot === 1) assert.deepEqual(categories, ["breakfast"]);
    else if (row.slot === 4) {
      assert.equal(categories.length, 1);
      assert.ok(["diet", "staple"].includes(categories[0]));
    } else {
      assert.ok(["meat", "seafood"].includes(categories[0]));
      assert.deepEqual(categories.slice(1), ["veggie"]);
    }
    assert.deepEqual(row, plan(row.date, row.slot, ...ids([row])));
  }
});

test("荤菜可选海鲜，按均分、评分次数择优，低分菜排在未评分菜之后", () => {
  const ratings = { 1: { avg: 4.9, n: 80 }, 2: five, 26: { avg: 5, n: 3 }, 51: { avg: 1, n: 9 } };
  assert.deepEqual(first({ dishes: menu(1, 2, 26, 51, 52), ratings }), plan(today, 3, 26, 52));
});

test("同分时轮换主菜小类，零次评分不视为高分", () => {
  const result = recommendEmptySlots({
    ...input, dishes: menu(1, 2, 3, 16, 20, 51), ratings: { 1: five, 2: { avg: 5, n: 0 } },
  });
  assert.equal(result[0].items[0].dishId, "1");
  const subs = result.slice(0, 3).map((s) => getDish(s.items[0].dishId).sub);
  assert.deepEqual(subs.sort(), ["beef", "chicken", "pork"]);
});

test("素菜分类里的肉末、排骨、鸡腿与海鲜不能作为素菜搭配", () => {
  const mixed = [48, 50, 59, 65, 66, 67, 68, 91, 92];
  const ratings = Object.fromEntries(mixed.map((id) => [id, five]));
  assert.deepEqual(first({ dishes: menu(1, ...mixed, 51), ratings }), plan(today, 3, 1, 51));
});

test("最近七天含边界和今天已吃的订单，旧菜号、历史分页重叠和补录时间不影响判断", () => {
  const history = [
    { ...order("2026-12-22", 3, 3), orderedAt: input.now },
    order("2026-12-23", 3, "xiang-wei-la-jiao-xiao-chao-rou", 51),
    order("2026-12-29", 2, "missing", 52),
  ];
  const params = {
    dishes: menu(1, 2, 3, 4, 51, 52, 53), existingMeals: [order(today, 1, 2)],
    ratings: { 1: five, 2: five, 3: { avg: 4, n: 1 }, 51: five, 52: five },
  };
  assert.deepEqual(first({ ...params, history }), plan(today, 3, 3, 53));
  assert.deepEqual(first({ ...params, history: [...history.toReversed(), ...history] }), plan(today, 3, 3, 53));
});

test("已过期的草稿和历史中误混的未来记录不算刚吃过", () => {
  const result = first({
    planSlots: [plan(today, 1, 51)], history: [order("2026-12-31", 3, 26)], ratings: { 26: five, 51: five },
  });
  assert.deepEqual(result, plan(today, 3, 26, 51));
});

test("全部候选近期都吃过时按最近一次就餐日选最久没吃的菜", () => {
  const history = [order("2026-12-29", 3, 1), order("2026-12-26", 3, 2), order("2026-12-24", 3, 1)];
  assert.deepEqual(first({ dishes: menu(1, 2, 51), history, ratings: { 1: five } }), plan(today, 3, 2, 51));
  const sameDay = [order("2026-12-29", 3, 1), order("2026-12-29", 2, 2)];
  assert.deepEqual(first({ dishes: menu(1, 2, 51), history: sameDay, ratings: { 1: five } }), plan(today, 3, 2, 51));
});

test("小菜库不凑重复菜，无合适候选时不生成空草稿", () => {
  assert.deepEqual(first({ dishes: menu(51, 51) }), plan(today, 3, 51));
  assert.deepEqual(first({ dishes: menu(73) }), plan(today, 3, 73));
  assert.deepEqual(recommendEmptySlots({ ...input, dishes: menu(80, 109, 120) }), []);
  assert.deepEqual(recommendEmptySlots({ ...input, dishes: [] }), []);
});

test("连续换一餐会轮换候选，保留其他建议，跳过已排和刚吃的高分菜", () => {
  const options = { ...input, history: [order("2026-12-29", 3, 1, 51)], ratings: { 1: five, 51: five } };
  const original = recommendEmptySlots(options);
  const before = structuredClone(original);
  const target = original[2];
  const once = replacePlanSuggestion(options, original, target);
  const twice = replacePlanSuggestion(options, once, target);
  assert.deepEqual(original, before);
  assert.deepEqual(twice.map(key), original.map(key));
  for (const [index, row] of original.entries()) {
    if (row !== target) assert.equal(twice[index], row);
  }
  assert.equal(new Set(ids([target, once[2], twice[2]])).size, 6);
  for (const list of [once, twice]) {
    assert.equal(new Set(ids(list)).size, 2 * list.length);
    assert.ok(ids(list).every((id) => id !== "1" && id !== "51"));
  }
});

test("换餐只剩一种素菜时保留素菜，荤菜在可用候选间循环", () => {
  const options = { ...input, dishes: menu(1, 2, 51), ratings: { 1: five } };
  const original = [first(options)];
  const swapped = replacePlanSuggestion(options, original, original[0]);
  assert.deepEqual(swapped, [plan(today, 3, 2, 51)]);
  assert.deepEqual(replacePlanSuggestion(options, swapped, swapped[0]), original);
  const limited = { ...options, history: [order("2026-12-29", 3, 2)] };
  assert.deepEqual(replacePlanSuggestion(limited, original, original[0]), original);
});

test("换餐前重查快照和饭点，已有草稿、订单或过期的餐次移出预览", () => {
  const list = recommendEmptySlots(input);
  for (const update of [{ existingMeals: [order(today, 3, 2)] }, { planSlots: [plan(today, 3, 1)] }, { now: at("21:00") }]) {
    assert.deepEqual(replacePlanSuggestion({ ...input, ...update }, list, list[0]), list.slice(1));
  }
  assert.deepEqual(replacePlanSuggestion(input, list, { date: today, slot: 1 }), list);
});

test("相同输入给出相同预览，不改动菜库、评分、历史、草稿或订单", () => {
  const params = {
    ...input, dishes: menu(1, 2, 26, 51, 52, 53), ratings: { 26: five },
    planSlots: [plan(today, 2, 2)], history: [order("2026-12-24", 3, 51)], existingMeals: [order(today, 4, 1)],
  };
  const before = structuredClone(params);
  const originalOrder = dishes.map((d) => d.id);
  const result = recommendEmptySlots(params);
  assert.deepEqual(recommendEmptySlots(params), result);
  replacePlanSuggestion(params, result, result[0]);
  assert.deepEqual(params, before);
  assert.deepEqual(dishes.map((d) => d.id), originalOrder);
});
