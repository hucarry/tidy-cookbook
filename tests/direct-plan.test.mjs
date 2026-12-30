import assert from "node:assert/strict";
import test from "node:test";
import * as jsx from "react/jsx-runtime";
import * as time from "../src/lib/meal-time.ts";
import { date, kitchen, line, load } from "./meal-test-utils.mjs";

const bj = (s) => Date.parse(s + "+08:00");
const clock = (s) => bj(`${date}T${s}`);

test("常用餐全有订单时晚餐 21 点到期，跨午夜仍默认下一餐饮日晚餐", () => {
  const taken = new Set(time.pickableDays(date).map((day) => time.mealKey(day, 3)));
  const pick = (now) => time.defaultPick(now, time.mealDayOf(now), taken);
  assert.deepEqual(pick(clock("20:59:59")), { date, slot: 3 });
  for (const now of [clock("21:00"), bj("2026-12-31T03:59:59")]) {
    const result = pick(now);
    assert.deepEqual(result, { date: "2026-12-31", slot: 3 });
    assert.equal(time.isMealOver(result.date, result.slot, now, date), false);
  }
  // 空闲的常用餐次仍优先于合单，周末午餐照常入选。
  taken.delete("2027-01-01:3");
  assert.deepEqual(pick(clock("21:00")), { date: "2027-01-01", slot: 3 });
  assert.deepEqual(pick(bj("2027-01-01T22:00")), { date: "2027-01-02", slot: 2 });
});

test("排餐按周一换周，跨年和凌晨 4 点前后只列今天至下周日", () => {
  const sunday = time.mealDayOf(bj("2027-01-04T03:59:59"));
  const monday = time.mealDayOf(bj("2027-01-04T04:00"));
  assert.deepEqual(time.planDays(sunday, 0), ["2027-01-03"]);
  assert.deepEqual(time.planDays(sunday, 1), time.planDays(monday, 0));
  assert.deepEqual(time.planDays(date, 0), [date, "2026-12-31", "2027-01-01", "2027-01-02", "2027-01-03"]);
  const next = time.planDays(date, 1);
  assert.equal(next.length, 7);
  assert.equal(next[0], monday);
  assert.equal(next.at(-1), "2027-01-10");
});

// 沿用 meal-sync 的组件测试方式，在连续点选间保留各挂钩的值。
function harness() {
  const states = new Map();
  let index, state;
  const value = (v, prev) => typeof v === "function" ? v(prev) : v;
  const react = {
    useRef(initial) { return state[index++] ??= { current: initial }; },
    useState(initial) {
      const i = index++;
      const local = state;
      if (!(i in local)) local[i] = value(initial);
      return [local[i], (v) => { local[i] = value(v, local[i]); }];
    },
    useMemo: (fn) => fn(), useCallback: (fn) => fn, useEffect() {},
  };
  return {
    render(Component, props) {
      if (!states.has(Component)) states.set(Component, []);
      state = states.get(Component);
      index = 0;
      return Component(props);
    },
    imports: {
      react, "react/jsx-runtime": jsx, vaul: { Drawer: {} }, sonner: { toast() {} },
      "@phosphor-icons/react": {}, "@/lib/ui": { ui: {} }, "@/lib/utils": { haptic() {}, cn() {} },
      "@/lib/use-guard": { useGuard: (fn) => fn }, "@/lib/use-back-close": { useBackClose() {} },
      "@/lib/meal-time": time, "@/lib/use-meals": { useMinuteClock: Date.now },
    },
  };
}

function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  return tree?.props ? [tree, ...nodes(tree.props.children)] : [];
}

const button = (tree, label) => nodes(tree).find((node) => node.props.children === label).props;
const byType = (tree, type) => nodes(tree).filter((node) => node.type === type).map((node) => node.props);

function planner(t, getState, request, detail = false) {
  let seq = 0;
  const actions = load("../src/lib/plan-actions.ts", { "./sync": { request } });
  const { imports, render } = harness();
  const useCart = Object.assign((select) => select(getState()), { getState });
  const { PlanDishButton, MealPicker } = load("../src/components/meal-picker.tsx", {
    ...imports, "@/lib/store": { useCart }, "@/lib/plan-actions": actions,
    "@/lib/sync": { useSyncStatus: () => getState().offline ? "offline" : "online" },
    "@/lib/meal-actions": { newReqId: () => String(++seq) },
  });
  const dish = { id: "1", name: "甲", category: "meat", tags: [], ingredients: [], steps: [] };
  const closeDetail = t.mock.fn();
  let props = { dish };
  if (detail) {
    const { DishSheet } = load("../src/components/dish-sheet.tsx", {
      ...imports, "./meal-picker": { PlanDishButton }, "./dish-thumb": { DishThumb: "img" },
      "@/data/dishes": { getDish: () => dish }, "@/data/custom-options": { CUSTOM_CONFIGS: {} },
      "@/lib/ui-store": { useDishSheet: (select) => select({ dishId: dish.id, close: closeDetail }) },
      "@/lib/icons": { metaIcon: {} }, "@/lib/dish-rating-store": { useDishRatings() {} },
      "@/lib/theme": { catTheme: { meat: {} }, NON_MEAL: new Set(), spicyLabel: {} },
      "@/lib/store": { useCart },
    });
    for (let i = 0; i < 2; i++) {
      byType(render(DishSheet), "button").find((b) => b["aria-label"] === "增加").onClick();
    }
    [props] = byType(render(DishSheet), PlanDishButton);
    assert.equal(props.qty, 3);
  }
  const root = render(PlanDishButton, props);
  const form = nodes(root).find((node) => node.props.onSaved);
  const panel = () => render(form.type, form.props);
  const picker = () => byType(panel(), MealPicker)[0];
  const choices = () => MealPicker(picker());
  const submit = () => byType(panel(), "button").at(-1);
  return { closeDetail, panel, picker, choices, submit };
}

test("详情排餐从同餐版本追加，保留备注规格，收到新快照后重试不重复加份，不动点菜单和订单", async (t) => {
  const k = kitchen(t);
  const meta = { ...line("1", 2), note: "少盐", options: "微辣" };
  const base = { type: "savePlan", reqId: "initial", date, slot: 3, rev: 0, items: [meta, line("2")] };
  assert.equal((await k.send(base)).ok, true);
  const before = k.messages[0];
  let cart = { ...before, offline: true };
  const sent = [];
  const request = async (op) => {
    sent.push(op);
    const ack = await k.send(op);
    if (ack.ok) cart = k.messages[0];
    return sent.length === 1 ? { ok: false, reason: "超时" } : ack;
  };
  const { closeDetail, picker, choices, submit } = planner(t, () => cart, request, true);
  assert.equal(submit().disabled, true);
  await submit().onClick();
  assert.equal(sent.length, 0);
  cart = before;
  picker().onChange({ date, slot: 3 });
  assert.equal(byType(choices(), "input").length, 0);
  const slots = byType(choices(), "button").slice(-4);
  assert.deepEqual(slots.map((s) => s.disabled), [true, false, false, false]);
  assert.equal(picker().drafts.get(time.mealKey(date, 3)), 2);
  await submit().onClick();
  assert.equal(closeDetail.mock.callCount(), 0);
  assert.equal(sent[0].slotId, before.planSlots[0].id);
  assert.equal(sent[0].rev, 1);
  const updated = [{ ...meta, qty: 5 }, line("2")];
  assert.deepEqual(sent[0].items, updated);
  assert.deepEqual(before.planSlots[0].items, base.items);
  await submit().onClick();
  assert.deepEqual(sent[1], sent[0]);
  assert.equal(closeDetail.mock.callCount(), 1);
  assert.deepEqual(cart.planSlots[0].items, updated);
  assert.equal(cart.planSlots[0].rev, 2);
  assert.deepEqual(cart.items, before.items);
  assert.deepEqual(cart.meals, before.meals);
});

test("抽菜可新建下周日宵夜草稿，默认排一份，不消耗点菜单", async (t) => {
  const k = kitchen(t);
  const cart = await k.send({ type: "pull" });
  const request = t.mock.fn(k.send);
  const { panel, picker, choices, submit } = planner(t, () => cart, request);
  button(panel(), "下周").onClick();
  assert.deepEqual(picker().days, time.planDays(date, 1));
  byType(choices(), "button")[6].onClick();
  byType(choices(), "button").at(-1).onClick();
  const pick = { date: "2027-01-10", slot: 4 };
  assert.deepEqual(picker().value, pick);
  await submit().onClick();
  const first = request.mock.calls[0].arguments[0];
  assert.equal(first.rev, 0);
  assert.equal(first.slotId, undefined);
  const [created] = k.messages[0].planSlots;
  assert.deepEqual({ date: created.date, slot: created.slot }, pick);
  assert.deepEqual(created.items, [line("1")]);
  assert.deepEqual(k.messages[0].items, cart.items);
});

test("并发冲突后不覆盖他人新建的草稿，重新确认才追加到新版本", async (t) => {
  const k = kitchen(t);
  let cart = await k.send({ type: "pull" });
  const request = t.mock.fn(k.send);
  const { picker, submit } = planner(t, () => cart, request);
  const other = { ...picker().value, type: "savePlan", reqId: "other", rev: 0, items: [line("2")] };
  assert.equal((await k.send(other)).ok, true);
  const latest = k.messages[0];
  await submit().onClick();
  assert.equal(k.messages.at(-1).code, "conflict");
  assert.equal(request.mock.callCount(), 1);
  cart = latest;
  await submit().onClick();
  const [first, second] = request.mock.calls.map((call) => call.arguments[0]);
  assert.notEqual(second.reqId, first.reqId);
  assert.equal(second.slotId, latest.planSlots[0].id);
  assert.deepEqual(k.messages[0].planSlots[0].items, [line("2"), line("1")]);
});

test("排餐切回今天会顺延，打开期间刚过饭点也不会提交", async (t) => {
  t.mock.method(Date, "now", () => clock("20:59"));
  const request = t.mock.fn();
  const { panel, picker, submit } = planner(t, () => ({ today: date, meals: [], planSlots: [] }), request);
  button(panel(), "下周").onClick();
  picker().onChange({ date: "2027-01-04", slot: 1 });
  button(panel(), "本周").onClick();
  assert.deepEqual(picker().value, { date, slot: 3 });
  const before = submit();
  assert.equal(before.disabled, false);
  Date.now.mock.mockImplementation(() => clock("21:00"));
  await before.onClick();
  assert.equal(request.mock.callCount(), 0);
  assert.equal(submit().disabled, true);
});

test("普通下单仅提示所选餐的草稿，实际请求只发送选中的点菜单行", async (t) => {
  const { imports, render } = harness();
  const cart = { today: date, items: [line("1"), line("2")], meals: [],
    planSlots: [{ date, slot: 3, items: [line("2")] }] };
  const useCart = Object.assign((select) => select(cart), { getState: () => cart });
  const placeOrder = t.mock.fn(async () => ({ ok: false }));
  const { OrderConfirmSheet } = load("../src/components/order-confirm-sheet.tsx", {
    ...imports, "@/lib/store": { useCart }, "@/lib/auth-store": { useAuth: () => false },
    "@/lib/sync": { useSyncStatus: () => "online" }, "@/lib/use-meals": { useMinuteClock: () => clock("15:00") },
    "@/lib/meal-actions": { newReqId: () => "order", placeOrder }, "@/data/dishes": { getDish() {} },
    "./meal-picker": { MealPicker: "picker" },
  });
  const panel = () => render(OrderConfirmSheet, { open: true, dishIds: ["1"] });
  const hint = () => nodes(panel()).find((n) => n.props.role === "status");
  assert.match(hint().props.children, /草稿会保留/);
  await byType(panel(), "button").at(-1).onClick();
  assert.deepEqual(placeOrder.mock.calls[0].arguments[0].items, [line("1")]);
  byType(panel(), "picker")[0].onChange({ date, slot: 4 });
  assert.equal(hint(), undefined);
});

test("抽菜与切换分类后的首屏都参与去重，有规格的菜先选规格", (t) => {
  const { render, imports } = harness();
  const dishes = Array.from({ length: 12 }, (_, i) => ({ id: String(i), category: "meat" }));
  const add = t.mock.fn(), openCustomOrder = t.mock.fn();
  const { DrawView } = load("../src/components/draw-view.tsx", {
    ...imports, "motion/react": { useMotionValue() {} }, "next/image": {},
    "@/data/dishes": { dishes, categories: [{ id: "meat", name: "肉类" }] },
    "@/data/custom-options": { CUSTOM_CONFIGS: { 0: {} } }, "@/lib/theme": { NON_MEAL: new Set() },
    "@/lib/store": { useCart: (select) => select({ add }) }, "@/lib/tab-store": { useTabs() {} },
    "@/lib/dish-rating-store": { useDishRatings() {} }, "@/lib/ui-store": { useDishSheet() {} },
    "./meal-picker": { PlanDishButton: "plan" }, "./dish-action": { customLabel: () => "选规格" },
    "./custom-option-drawer": { openCustomOrder },
  }, { Math: Object.assign(Object.create(Math), { random: () => 0 }), setTimeout: (fn) => fn() });
  const view = () => render(DrawView);
  const top = () => byType(view(), "plan")[0].dish.id;
  byType(view(), "button").at(-1).onClick();
  assert.deepEqual(openCustomOrder.mock.calls[0].arguments, ["0", 1]);
  assert.equal(add.mock.callCount(), 0);
  for (const filter of ["全部", "肉类"]) {
    button(view(), filter).onClick();
    const seen = new Set();
    for (let i = 0; i < 11; i++) {
      seen.add(top());
      if (i < 10) byType(view(), "button").at(-2).onClick();
    }
    assert.equal(seen.size, 11);
  }
  byType(view(), "button").at(-1).onClick();
  assert.deepEqual(add.mock.calls[0].arguments, [top()]);
});
