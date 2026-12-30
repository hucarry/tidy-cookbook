import assert from "node:assert/strict";
import test from "node:test";
import * as jsx from "react/jsx-runtime";
import * as zustand from "zustand";
import * as time from "../src/lib/meal-time.ts";
import { date, line, load } from "./meal-test-utils.mjs";

const lunch = { id: "draft", date, slot: 2, rev: 3, items: [line("1", 2), line("2")] };
const order = { id: "first", mealDate: date, slot: 2, rev: 4, items: [line("1"), line("3", 2)] };
const at = (hour) => Date.parse(`${date}T${hour}:00:00+08:00`);

function text(node) {
  if (Array.isArray(node)) return node.map(text).join("");
  if (node?.props) return text(node.props.children);
  return typeof node === "string" || typeof node === "number" ? String(node) : "";
}

function* elements(node) {
  if (Array.isArray(node)) {
    for (const child of node) yield* elements(child);
  } else if (node?.props) {
    yield node;
    yield* elements(node.props.children);
  }
}

function find(root, type, matches = () => true) {
  const node = [...elements(root)].find((n) => (n.type === type || n.type?.name === type) && matches(n));
  assert.ok(node, `找不到 ${type}`);
  return node;
}

const button = (root, label) => find(root, "button", (n) => text(n) === label).props;

// 按组件和 key 保留状态，手动重绘以模拟断线、跨过饭点或收到新快照。
function setup(t, planSlots = [lunch], meals = []) {
  const state = new Map();
  let hooks, cursor, seq = 0;
  function useState(init) {
    const slots = hooks;
    const i = cursor++;
    if (!(i in slots)) slots[i] = typeof init === "function" ? init() : init;
    return [slots[i], (next) => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
  }
  function render({ type, key, props }) {
    const name = type.name + key;
    if (!state.has(name)) state.set(name, []);
    hooks = state.get(name);
    cursor = 0;
    return type(props);
  }

  const app = {
    today: date, planSlots, meals, status: "online", browser: { onLine: true }, now: at(10),
    save: t.mock.fn(async () => ({ ok: true })),
    confirm: t.mock.fn(async () => ({ ok: true })),
    wakeUp: t.mock.fn(),
    estimateRows: [],
  };
  t.mock.method(Date, "now", () => app.now);
  const { usePrepUi, selectPrepMeals } = load("../src/lib/prep-store.ts", {
    zustand, "zustand/middleware": { persist: (init) => init }, "./meal-time": time,
  });
  const shared = {
    "react/jsx-runtime": jsx,
    react: { useState, useRef: (current) => useState({ current })[0], useMemo: (fn) => fn() },
    "@/lib/meal-time": time, "@/lib/use-meals": { useMinuteClock: Date.now },
    "@/lib/icons": { prepTabIcon: {}, catIcon: {} }, "@phosphor-icons/react": {},
    "@/lib/ui": { ui: {} }, "@/lib/utils": { cn() {}, haptic() {} },
  };
  const { WeeklyPlanView } = load("../src/components/weekly-plan-view.tsx", {
    ...shared,
    "@/lib/confirm-store": { useConfirm: Object.assign(() => false, {
      getState: () => ({ confirm: (opts) => { app.dialog = opts; } }),
    }) },
    "@/lib/meal-actions": { newReqId: () => String(++seq) },
    "@/lib/sync": { useSyncStatus: () => app.status, getSyncStatus: () => app.status, wakeUp: app.wakeUp },
    "@/lib/use-back-close": { useBackClose() {} },
    "@/data/dishes": { getDish: (id) => ({ name: "菜" + id }) },
    "@/lib/shopping": { buildShoppingList(rows) { app.estimateRows = rows; return []; } },
    "./dish-picker-sheet": { DishPickerSheet: "picker", QtyStepper: "stepper" },
    "./dish-thumb": {}, "./grouped-list": {}, sonner: { toast() {} }, vaul: { Drawer: {} },
  }, { navigator: app.browser });
  const { PrepView } = load("../src/components/prep-view.tsx", {
    ...shared, "next/dynamic": { default: () => WeeklyPlanView },
    "@/lib/prep-store": { usePrepUi }, "@/lib/store": { useCart: (select) => select(app) },
    "@/lib/plan-actions": { savePlanSlot: app.save, confirmPlanSlot: app.confirm },
  }, { window: { scrollTo() {} } });
  const prep = () => render(jsx.jsx(PrepView, {}));
  prep().props.openWeeklyPlan();
  const week = () => render(find(render(prep()), "WeeklyPlanView"));
  const row = (slot = 2, day = date) => find(week(), "article", (n) =>
    n.props["aria-label"] === `${time.shortDate(day, date)} · ${time.slotName(slot)}`);
  return Object.assign(app, {
    prep, week, row, usePrepUi, selectPrepMeals,
    estimate: () => render(find(week(), "Estimate")),
    editor: () => render(find(week(), "SlotEditor")),
  });
}

test("预估按整周和饭点筛草稿，过期草稿可回看，正式单不重复计算", (t) => {
  const app = setup(t, [
    { ...lunch, slot: 1, items: [line("3")] },
    { ...lunch, date: time.addDays(date, -1), items: [line("4")] },
    lunch,
    { ...lunch, date: time.addDays(date, 7), items: [line("5")] },
  ], [order]);
  const names = () => app.estimateRows.map((r) => r.dish.name);
  assert.match(text(app.row(1)), /已过饭点.*草稿.*菜3 ×1/);
  assert.doesNotMatch(text(app.row(1)), /编辑|确认下单/);
  button(app.week(), "晚餐").onClick();
  assert.match(text(app.estimate()), /1 餐.*计入已过饭点的 2 餐/);
  assert.deepEqual(names(), ["菜1", "菜2"]);
  app.now = at(14);
  assert.match(text(app.estimate()), /0 餐/);
  assert.deepEqual(names(), []);
  find(app.estimate(), "input").props.onChange({ target: { checked: true } });
  assert.match(text(app.estimate()), /3 餐/);
  assert.deepEqual(names(), ["菜3", "菜4", "菜1", "菜2"]);
  button(app.week(), "下周").onClick();
  assert.match(text(app.estimate()), /1 餐/);
  assert.deepEqual(names(), ["菜5"]);
});

test("逐单显示正式菜品，只合入最早一单。打开确认框后掉线也不发请求", async (t) => {
  const app = setup(t, [lunch], [order, { ...order, id: "second", items: [line("1", 8)] }]);
  const submit = () => button(app.row(), "确认下单");
  assert.match(text(app.row()), /正式单 1菜1 ×1、菜3 ×2.*正式单 2菜1 ×8/);
  assert.match(text(app.row()), /合入第 1 单后菜1 ×3（\+2）、菜2 ×1（\+1）/);
  submit().onClick();
  assert.match(app.dialog.desc, /增加 3 份.*菜1 ×3（\+2）/);
  app.browser.onLine = false;
  app.dialog.onConfirm();
  assert.equal(app.confirm.mock.callCount(), 0);
  app.browser.onLine = true;
  submit().onClick();
  app.status = "offline";
  assert.equal(submit().disabled, true);
  app.dialog.onConfirm();
  assert.equal(app.confirm.mock.callCount(), 0);
  app.status = "online";
  submit().onClick();
  app.meals = [{ ...order, rev: 5 }];
  app.confirm.mock.mockImplementationOnce(async () => ({ ok: false, code: "conflict" }));
  app.dialog.onConfirm();
  await Promise.resolve();
  assert.deepEqual(app.confirm.mock.calls[0].arguments[0].mergeTarget, { id: "first", rev: 4 });
  assert.equal(app.wakeUp.mock.callCount(), 1);
  submit().onClick();
  app.dialog.onConfirm();
  await Promise.resolve();
  assert.deepEqual(app.confirm.mock.calls[1].arguments[0].mergeTarget, { id: "first", rev: 5 });
  assert.equal(app.usePrepUi.getState().date, date);
});

test("离线保留本地编辑，冲突时保留增删改量，核对后以新版和新请求号重试", async (t) => {
  const original = { ...lunch, items: [...lunch.items, line("3")] };
  const app = setup(t, [original]);
  app.status = "offline";
  button(app.row(), "编辑").onClick();
  button(app.editor(), "添加菜品").onClick();
  const picker = find(app.editor(), "picker").props;
  picker.onSetQty("1", 4);
  picker.onSetQty("2", 0);
  picker.onSetQty("4", 1);
  picker.onClose();
  const save = () => button(app.editor(), "保存草稿");
  assert.equal(save().disabled, true);
  app.status = "online";
  const submit = save();
  assert.equal(submit.disabled, false);
  app.status = "connecting";
  submit.onClick();
  assert.equal(app.save.mock.callCount(), 0);
  app.status = "online";
  app.save.mock.mockImplementationOnce(async () => ({ ok: false, code: "conflict" }));
  save().onClick();
  await Promise.resolve();
  assert.equal(app.wakeUp.mock.callCount(), 1);
  assert.equal(save().disabled, true);
  assert.match(text(app.editor()), /菜1 2 → 4 份、菜2 1 → 0 份、菜4 0 → 1 份/);

  const latest = { ...line("1", 5), note: "少盐", options: "小份" };
  app.planSlots = [{ ...lunch, rev: 4, items: [latest, line("2"), line("3", 3), line("5")] }];
  assert.match(text(app.editor()), /最新草稿.*菜1 ×5/);
  button(app.editor(), "保留我的改动").onClick();
  assert.equal(app.save.mock.callCount(), 1);
  assert.equal(save().disabled, false);
  save().onClick();
  await Promise.resolve();
  const [before, retry] = app.save.mock.calls.map((call) => call.arguments[0]);
  assert.notEqual(retry.reqId, before.reqId);
  assert.equal(retry.rev, 4);
  assert.equal(retry.slotId, lunch.id);
  assert.deepEqual(retry.items, [{ ...latest, qty: 4 }, line("3", 3), line("5"), line("4")]);
  assert.equal(app.editor().props.open, false);
});

test("编辑时原草稿被删除，只将改过的菜带入新草稿", async (t) => {
  const app = setup(t);
  button(app.row(), "编辑").onClick();
  find(app.editor(), "stepper").props.onChange(3);
  app.planSlots = [];
  assert.equal(button(app.editor(), "保存草稿").disabled, true);
  button(app.editor(), "保留我的改动").onClick();
  button(app.editor(), "保存草稿").onClick();
  await Promise.resolve();
  const [saved] = app.save.mock.calls[0].arguments;
  assert.equal(saved.rev, 0);
  assert.equal(saved.slotId, undefined);
  assert.deepEqual(saved.items, [line("1", 3)]);
});

test("草稿重建后即便版本号相同也须重新核对，同步后用新的草稿标识保存", async (t) => {
  const app = setup(t);
  button(app.row(), "编辑").onClick();
  find(app.editor(), "stepper").props.onChange(3);
  app.planSlots = [{ ...lunch, id: "replacement", items: [line("5")] }];
  assert.equal(button(app.editor(), "保存草稿").disabled, true);
  button(app.editor(), "保留我的改动").onClick();
  button(app.editor(), "保存草稿").onClick();
  await Promise.resolve();
  const [saved] = app.save.mock.calls[0].arguments;
  assert.equal(saved.slotId, "replacement");
  assert.equal(saved.rev, lunch.rev);
  assert.deepEqual(saved.items, [line("5"), line("1", 3)]);
});

test("编辑期间到了饭点，旧按钮无法再保存或确认", (t) => {
  const app = setup(t);
  const submit = button(app.row(), "确认下单");
  button(app.row(), "编辑").onClick();
  find(app.editor(), "stepper").props.onChange(3);
  const save = button(app.editor(), "保存草稿");
  app.now = at(14);
  submit.onClick();
  save.onClick();
  assert.equal(app.save.mock.callCount(), 0);
  assert.equal(app.confirm.mock.callCount(), 0);
  assert.equal(button(app.editor(), "保存草稿").disabled, true);
  assert.equal(find(app.editor(), "stepper").props.disabled, true);
});

test("下周订单确认成功才直达对应日期的备菜菜品，网络失败重试复用请求号", async (t) => {
  const day = time.addDays(date, 7);
  const app = setup(t, [{ ...lunch, date: day }], [order]);
  const ui = app.usePrepUi.getState;
  ui().setSeg("shop");
  ui().setDate(date);
  assert.equal(ui().seg, "shop");
  ui().setRange("thisWeek");
  button(app.week(), "下周").onClick();
  const submit = () => button(app.row(2, day), "确认下单").onClick();
  app.confirm.mock.mockImplementationOnce(async () => ({ ok: false }));
  submit();
  await Promise.resolve();
  assert.equal(ui().range, "thisWeek");
  assert.equal(ui().seg, "shop");
  submit();
  app.meals = [order, { ...order, id: "new", mealDate: day }];
  await Promise.resolve();
  assert.equal(app.confirm.mock.calls[0].arguments[0].reqId, app.confirm.mock.calls[1].arguments[0].reqId);
  assert.equal(app.prep().type.name, "PrepOrders");
  assert.deepEqual([ui().seg, ui().range, ui().date], ["dishes", "date", day]);
  const shown = app.selectPrepMeals(app.meals, date, ui().range, ui().date);
  assert.deepEqual(shown.meals, [app.meals[1]]);
});
