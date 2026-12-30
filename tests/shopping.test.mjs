import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// 让 Node 的 strip-types 测试支持应用中的无后缀 TS 导入和 JSON。
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (["../data/dishes", "./raw", "./ingredients", "./protocol"].includes(specifier)) {
      return nextResolve(specifier + ".ts", context);
    }
    const resolved = nextResolve(specifier, context);
    return specifier.endsWith(".json") ? { ...resolved, importAttributes: { type: "json" } } : resolved;
  },
});
const { buildMealShoppingList, buildShoppingList, increasedIngredientNames, isBought } =
  await import("../src/lib/shopping.ts");
const { dishById } = await import("../src/data/dishes.ts");
hooks.deregister();

const row = (id, qty = 1) => ({ dishId: String(id), qty });
const meal = (id, ...items) => ({ id, items });
const findItem = (groups, name) => {
  const matches = groups.flatMap((g) => g.items).filter((i) => i.name === name);
  assert.equal(matches.length, 1, name);
  return matches[0];
};

// 用真实菜号覆盖菜谱中同时出现数字和中文用量的 28 种食材。
const mixedAmounts = [
  ["生抽", [1, 11], "1.5勺"],
  ["老抽", [1, 7, 124], "1.5勺 + 几滴"],
  ["盐", [1, 11, 13, 126, 90], "1.5小勺 + 3g + 适量 + 少许"],
  ["淀粉", [2, 6, 8], "1小勺 + 1勺 + 适量"],
  ["料酒", [2, 40], "1.5勺"],
  ["红椒", [3, 4], "1.5个"],
  ["香油", [4, 13, 76], "1勺 + 几滴 + 少许"],
  ["青椒", [5, 129, 62], "1.5个 + 2根"],
  ["糖", [5, 21, 27], "1.5小勺 + 少许"],
  ["洋葱", [6, 24], "1.5个"],
  ["冰糖", [7, 24, 79], "40g + 适量"],
  ["白芝麻", [8, 21], "1小勺 + 少许"],
  ["白糖", [8, 127, 80], "3勺 + 半小勺 + 30g"],
  ["蚝油", [9, 124, 57], "3勺"],
  ["胡萝卜", [14, 65, 75], "1.5根 + 几片"],
  ["食用油", [124, 125, 127], "1勺 + 适量 + 少许"],
  ["清水", [126, 22, 130], "120ml + 适量"],
  ["蜂蜜", [22, 63], "1勺 + 少许（可省）"],
  ["豆瓣酱", [24, 32], "1.5勺"],
  ["豌豆", [28, 73], "1小把 + 少许"],
  ["白醋", [31, 60, 80], "半勺 + 1小勺 + 几滴"],
  ["葱花", [90, 91], "2根 + 少许"],
  ["白菜", [54, 70], "半颗 + 300g"],
  ["枸杞", [56, 65], "1小把 + 少许"],
  ["虾皮", [70, 100], "1小把 + 少许"],
  ["圆白菜", [74, 75], "200g + 几叶"],
  ["水果甜玉米", [86, 87], "1.5根"],
  ["焙煎芝麻沙拉汁", [86, 89], "2勺 + 适量"],
];

for (const [name, ids, expected] of mixedAmounts) {
  test(`混合用量：${name} ${expected}`, () => {
    const groups = buildShoppingList(ids.map((id) => ({ dish: dishById.get(String(id)), qty: 1 })));
    assert.equal(findItem(groups, name).amount, expected);
  });
}

test("跨单合并时半勺按份数累加，文字用量与来源分别去重", () => {
  const groups = buildMealShoppingList([
    meal("A", row(11, 3), row(1, 2)),
    meal("B", row(11), row(126)),
  ]);
  const sauce = findItem(groups, "生抽");
  assert.equal(sauce.amount, "4勺");
  assert.deepEqual(sauce.mealIds, ["A", "B"]);
  assert.deepEqual(sauce.from, [dishById.get("11").name, dishById.get("1").name]);
  assert.equal(findItem(groups, "盐").amount, "3g + 少许 + 适量");
});

test("青红椒的各半个与各一个按份相加，保留「各」", () => {
  const groups = buildMealShoppingList([meal("A", row(6, 2), row(60, 3))]);
  assert.equal(findItem(groups, "青红椒").amount, "各3.5个");
});

test("逐道菜核对加量与减量，未标具体用量的食材也能识别加量", () => {
  for (const dish of dishById.values()) {
    const before = [row(dish.id)];
    const after = [row(dish.id, 3)];
    const names = new Set(dish.ingredients.flatMap((g) => g.items.map((i) => i.name)));
    assert.deepEqual(increasedIngredientNames(before, after), names, dish.name);
    assert.deepEqual(increasedIngredientNames(after, before), new Set(), dish.name);
  }
});

test("同单加份时数字、半量和文字用量都要重新确认，未加量的食材不受影响", () => {
  const before = [row(1), row(11)];
  const after = [row(1), row(11, 2)];
  const increased = increasedIngredientNames(before, after);
  assert.deepEqual(increased, new Set(["荷兰豆", "广式腊肠", "蒜", "姜", "生抽", "盐", "糖"]));
  assert.deepEqual(increasedIngredientNames(after, before), new Set());
  assert.deepEqual(increasedIngredientNames(before, [...before].reverse()), new Set());
});

test("新增菜品按食材实际用量判断加量，不把等量替换或减量算作增加", () => {
  assert.ok(increasedIngredientNames([row(1)], [row(1), row(11)]).has("生抽"));
  assert.ok(!increasedIngredientNames([row(1)], [row(11, 2)]).has("生抽"));
  assert.ok(!increasedIngredientNames([row(1)], [row(11)]).has("生抽"));
  assert.ok(increasedIngredientNames([row(1)], [row(13)]).has("盐"));
});

test("仅清理加量订单的旧勾选，相关订单全部重新满足才算买齐", () => {
  const before = [row(1)];
  const after = [row(1, 2)];
  const other = meal("B", row(11));
  const marks = [
    { mealId: "A", name: "生抽" },
    { mealId: "B", name: "生抽" },
  ];
  const original = buildMealShoppingList([meal("A", ...before), other]);
  assert.ok(!isBought(findItem(original, "生抽"), [marks[0]]));
  assert.ok(isBought(findItem(original, "生抽"), marks));
  const increased = increasedIngredientNames(before, after);
  const valid = marks.filter((m) => m.mealId !== "A" || !increased.has(m.name));
  const current = buildMealShoppingList([meal("A", ...after), other]);
  const sauce = findItem(current, "生抽");
  assert.ok(!isBought(sauce, valid));
  assert.ok(isBought(findItem(buildMealShoppingList([other]), "生抽"), valid));
  assert.ok(isBought(sauce, [...valid, { mealId: "A", name: "生抽" }]));
});
