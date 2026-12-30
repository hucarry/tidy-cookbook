import assert from "node:assert/strict";
import test from "node:test";
import * as jsx from "react/jsx-runtime";
import * as time from "../src/lib/meal-time.ts";
import { date, kitchen, line, load } from "./meal-test-utils.mjs";

const batch = load("../src/lib/plan-batch.ts", { "./meal-time": time });
const day = (offset) => time.addDays(date, offset);
const at = (hour) => Date.parse(`${date}T${hour}:00:00+08:00`);
const draft = (offset, slot, items = [line("1")]) => ({
  id: time.mealKey(day(offset), slot), date: day(offset), slot, rev: 3, items,
});
const order = (offset, slot) => ({ mealDate: day(offset), slot });

function preview(mode, planSlots, existingMeals = []) {
  let seq = 0;
  const snapshot = { today: date, now: at(10), planSlots, existingMeals };
  const rows = batch.buildPlanBatch({
    ...snapshot, mode, monday: day(-2), hasDish: (id) => id !== "missing", newReqId: () => `${mode}-${++seq}`,
  });
  const actions = {
    current: () => snapshot,
    onChange: (index, next) => { rows[index] = next; },
    onStale: () => {},
    onSaveSlot: () => assert.fail("不应保存草稿"),
    onConfirmSlot: () => assert.fail("不应确认下单"),
  };
  return { rows, snapshot, actions, run: (index) => batch.runPlanBatch(rows, actions, index) };
}

test("跨年复制整周草稿，保留备注和选项，只向下周同一空餐发新建请求", async (t) => {
  const item = { ...line("1", 2), note: "少盐", options: "小份" };
  const first = draft(-2, 1, [item]);
  const plans = [
    draft(4, 4), draft(0, 3), draft(0, 2), draft(7, 2), first,
    draft(-3, 4), draft(2, 1, []), draft(1, 2, [line("1"), line("missing")]),
  ];
  const initial = structuredClone(plans);
  const { rows, actions, run } = preview("copy", plans, [order(7, 3)]);
  assert.deepEqual(plans, initial);
  assert.deepEqual(rows.map((r) => [r.date, r.slot, r.reason]), [
    ["2027-01-04", 1, undefined],
    ["2027-01-06", 2, "已有草稿"],
    ["2027-01-06", 3, "已有正式订单"],
    ["2027-01-07", 2, "含已下架的菜"],
    ["2027-01-10", 4, undefined],
  ]);
  item.qty = 9;
  first.items.push(line("2"));
  actions.onSaveSlot = t.mock.fn(async () => ({ ok: true }));
  await run();
  assert.deepEqual(actions.onSaveSlot.mock.calls.map((c) => c.arguments[0]), [
    { date: day(5), slot: 1, rev: 0, reqId: "copy-1", items: [{ ...item, qty: 2 }] },
    { date: day(11), slot: 4, rev: 0, reqId: "copy-2", items: [line("1")] },
  ]);
});

test("整周确认按日期餐次排序，跳过过期、占用、含下架菜的整餐，冻结预览的版本与明细", () => {
  const dinner = draft(1, 3, [line("2", 2)]);
  const { rows } = preview("confirm", [
    dinner, draft(0, 4), draft(-1, 3), draft(0, 3, [line("1"), line("missing")]),
    draft(0, 2), draft(0, 1), draft(5, 1), draft(2, 3, []),
  ], [order(0, 2), order(0, 2)]);
  dinner.rev++;
  dinner.items[0].qty = 5;
  assert.deepEqual(rows.slice(0, 4).map((r) => [r.status, r.reason, r.request]), [
    ["skipped", "已过饭点", undefined],
    ["skipped", "已过饭点", undefined],
    ["skipped", "已有正式订单", undefined],
    ["skipped", "含已下架的菜", undefined],
  ]);
  assert.deepEqual(rows.slice(4).map((r) => r.request.args), [
    { slotId: draft(0, 4).id, rev: 3, reqId: "confirm-1" },
    { slotId: dinner.id, rev: 3, reqId: "confirm-2" },
  ]);
  assert.deepEqual(rows.at(-1).items, [line("2", 2)]);
});

test("逐餐等待回执，超时和异常不阻断后续餐，只允许原号重试指定失败餐", async (t) => {
  const plans = [1, 2, 3, 4].map((slot) => draft(1, slot));
  const { actions, rows, run, snapshot } = preview("confirm", plans);
  const first = Promise.withResolvers();
  const confirm = t.mock.fn(async () => ({ ok: true }));
  confirm.mock.mockImplementationOnce(() => first.promise);
  confirm.mock.mockImplementationOnce(async () => ({ ok: false, reason: "超时" }), 1);
  confirm.mock.mockImplementationOnce(async () => { throw Error("断线"); }, 2);
  actions.onConfirmSlot = confirm;
  const running = run();
  assert.equal(confirm.mock.callCount(), 1);
  assert.deepEqual(rows.map((r) => r.status), ["sending", "ready", "ready", "ready"]);
  first.resolve({ ok: true });
  await running;
  assert.deepEqual(rows.map((r) => r.status), ["success", "failed", "failed", "success"]);
  assert.equal(rows[1].reason, "超时");
  await run();
  await run(0);
  assert.equal(confirm.mock.callCount(), 4);
  // 回执丢失后已经收到了消费草稿的快照，仍要用原始参数取回结果。
  snapshot.planSlots = [];
  snapshot.existingMeals = [order(1, 2)];
  await run(1);
  await run(1);
  const calls = confirm.mock.calls.map((c) => c.arguments[0]);
  assert.deepEqual(calls.map((c) => c.reqId), ["confirm-1", "confirm-2", "confirm-3", "confirm-4", "confirm-2"]);
  assert.deepEqual(calls[4], { reqId: "confirm-2", slotId: plans[1].id, rev: 3 });
  assert.deepEqual(rows.map((r) => r.status), ["success", "success", "failed", "success"]);
});

test("逐餐检查实时快照和饭点，断网保留未发送项，恢复后不重放成功、冲突或跳过项", async (t) => {
  const plans = [draft(0, 2), draft(0, 3), draft(0, 4), draft(1, 1), draft(1, 2), draft(1, 3), draft(1, 4)];
  const { rows, actions, snapshot, run } = preview("confirm", plans);
  let online = true;
  actions.current = () => online ? snapshot : null;
  actions.onStale = t.mock.fn();
  actions.onConfirmSlot = t.mock.fn(async () => ({ ok: true }));
  actions.onConfirmSlot.mock.mockImplementationOnce(async () => {
    online = false;
    return { ok: true };
  });
  await run();
  assert.equal(actions.onConfirmSlot.mock.callCount(), 1);
  assert.equal(rows[1].status, "ready");
  online = true;
  snapshot.now = at(21);
  snapshot.existingMeals = [order(0, 4)];
  plans[3].rev++;
  plans[4].id = "replacement";
  actions.onConfirmSlot.mock.mockImplementationOnce(async () => ({
    ok: false, code: "conflict", reason: "版本冲突",
  }));
  await run();
  await run(5);
  assert.deepEqual(rows.map((r) => r.reason ?? r.status), [
    "success", "已过饭点", "已有正式订单", "草稿已变更，请重新预览",
    "草稿已变更，请重新预览", "版本冲突", "success",
  ]);
  assert.equal(actions.onConfirmSlot.mock.callCount(), 3);
  assert.equal(actions.onStale.mock.callCount(), 1);
});

test("复制遇到并发新增时不覆盖对方的草稿，丢回执后再提交仍只有一份", async (t) => {
  const { send } = kitchen(t);
  const { rows, actions, snapshot, run } = preview("copy", [1, 2, 3, 4].map((slot) => draft(1, slot)));
  const target = { date: day(8), rev: 0, items: [line("2", 3)] };
  // 第 2 餐还没收到对方的新快照，由服务端拒绝；第 3、4 餐本地就能拦截。
  assert.ok((await send({ type: "savePlan", ...target, reqId: "other", slot: 2 })).ok);
  snapshot.planSlots.push(draft(8, 3));
  snapshot.existingMeals.push(order(8, 4));
  actions.onSaveSlot = t.mock.fn(async (args) => {
    const ack = await send({ type: "savePlan", ...args });
    return args.slot === 1 && actions.onSaveSlot.mock.callCount() === 1 ? { ok: false } : ack;
  });
  await run();
  assert.deepEqual(rows.map((r) => r.status), ["failed", "skipped", "skipped", "skipped"]);
  assert.equal(actions.onSaveSlot.mock.callCount(), 2);
  const before = await send({ type: "pull" });
  snapshot.planSlots = before.planSlots;
  await run(0);
  assert.equal(rows[0].status, "success");
  assert.deepEqual(actions.onSaveSlot.mock.calls[2].arguments, actions.onSaveSlot.mock.calls[0].arguments);
  assert.deepEqual(before.planSlots.map((p) => [p.slot, p.rev, p.items]), [
    [1, 1, [line("1")]], [2, 1, target.items],
  ]);
  assert.deepEqual(await send({ type: "pull" }), before);
});

test("发送失败后目标餐已有正式单或已过饭点，重试也不能填入草稿或下单", async (t) => {
  const copy = preview("copy", [draft(0, 3)]);
  copy.actions.onSaveSlot = t.mock.fn(async () => ({ ok: false }));
  await copy.run();
  copy.snapshot.existingMeals = [order(7, 3)];
  await copy.run(0);
  assert.equal(copy.rows[0].reason, "已有正式订单");
  assert.equal(copy.actions.onSaveSlot.mock.callCount(), 1);

  const confirm = preview("confirm", [draft(0, 2)]);
  confirm.actions.onConfirmSlot = t.mock.fn(async () => ({ ok: false }));
  await confirm.run();
  confirm.snapshot.now = at(14);
  await confirm.run(0);
  assert.equal(confirm.rows[0].reason, "已过饭点");
  assert.equal(confirm.actions.onConfirmSlot.mock.callCount(), 1);
});

test("真实确认回执丢失、另端抢占餐次，单餐重试不重复下单、不合并、不撤销其他餐", async (t) => {
  const { send } = kitchen(t);
  for (const slot of [1, 2, 3]) {
    const ack = await send({
      type: "savePlan", reqId: `draft-${slot}`, date: day(1), slot, rev: 0, items: [line("1", 2)],
    });
    assert.ok(ack.ok);
  }
  const snap = await send({ type: "pull" });
  const { rows, actions, snapshot, run } = preview("confirm", snap.planSlots, snap.meals);
  assert.ok((await send({
    type: "placeOrder", date: day(1), slot: 2, reqId: "other", items: [line("1")],
  })).ok);
  actions.onConfirmSlot = t.mock.fn(async (args) => {
    const ack = await send({ type: "confirmPlan", ...args });
    if (actions.onConfirmSlot.mock.callCount() === 1) throw Error("丢失回执");
    return ack;
  });
  await run();
  assert.deepEqual(rows.map((r) => r.status), ["failed", "skipped", "success"]);
  const after = await send({ type: "pull" });
  assert.deepEqual(after.planSlots, [snap.planSlots[1]]);
  assert.deepEqual(after.meals.filter((m) => m.mealDate === day(1)).map((m) =>
    [m.slot, m.items.map((i) => line(i.dishId, i.qty))]), [
    [1, [line("1", 2)]], [2, [line("1")]], [3, [line("1", 2)]],
  ]);
  snapshot.planSlots = after.planSlots;
  snapshot.existingMeals = after.meals;
  await run(0);
  assert.equal(rows[0].status, "success");
  assert.deepEqual(await send({ type: "pull" }), after);
});

// 用与 weekly-plan-view.test.mjs 相同的方式重绘真实组件，保留抽屉的状态。
function* elements(node) {
  if (Array.isArray(node)) {
    for (const child of node) yield* elements(child);
  } else if (node?.props) {
    yield node;
    yield* elements(node.props.children);
  }
}

function text(node) {
  if (Array.isArray(node)) return node.map(text).join("");
  if (node?.props) return text(node.props.children);
  return typeof node === "string" || typeof node === "number" ? String(node) : "";
}

function button(root, label) {
  const found = [...elements(root)].find((n) => n.type === "button" && text(n) === label);
  assert.ok(found, `找不到按钮 ${label}`);
  return found.props;
}

function view(t, plans) {
  const hooks = [];
  let cursor = 0, seq = 0;
  function useState(init) {
    const i = cursor++;
    if (!(i in hooks)) hooks[i] = typeof init === "function" ? init() : init;
    return [hooks[i], (next) => { hooks[i] = typeof next === "function" ? next(hooks[i]) : next; }];
  }
  const props = {
    today: date, planSlots: plans, existingMeals: [],
    onSaveSlot: t.mock.fn(async () => ({ ok: true })),
    onConfirmSlot: t.mock.fn(async () => ({ ok: true })),
    onConfirmed: t.mock.fn(),
  };
  const browser = { onLine: true };
  const status = () => browser.onLine ? "online" : "offline";
  t.mock.method(Date, "now", () => at(10));
  const { WeeklyPlanView } = load("../src/components/weekly-plan-view.tsx", {
    "react/jsx-runtime": jsx,
    react: { useState, useRef: (current) => useState({ current })[0], useLayoutEffect: (fn) => fn() },
    "@/lib/plan-batch": batch, "@/lib/meal-time": time, "@/lib/use-meals": { useMinuteClock: Date.now },
    "@/lib/meal-actions": { newReqId: () => String(++seq) },
    "@/lib/sync": { getSyncStatus: status, useSyncStatus: status, wakeUp() {} },
    "@/lib/utils": { cn() {} }, "@/lib/ui": { ui: {} }, "@/lib/use-back-close": { useBackClose() {} },
    "@/lib/icons": { prepTabIcon: {} }, "@phosphor-icons/react": {}, "./grouped-list": {},
    "@/data/dishes": { getDish: (id) => id !== "missing" && { name: "菜" + id } },
    sonner: { toast() {} }, vaul: { Drawer: {} },
  }, { navigator: browser });
  const week = () => { cursor = 0; return WeeklyPlanView(props); };
  const sheet = () => {
    const drawer = [...elements(week())].find((node) => node.type?.name === "BatchSheet");
    return drawer.type(drawer.props);
  };
  return { props, browser, week, sheet };
}

test("复制入口先预览，断网时不能提交，复制完成后可以直接查看下周", async (t) => {
  const { props, browser, week, sheet } = view(t, [draft(0, 2), draft(1, 3), draft(7, 2)]);
  button(week(), "复制本周到下周").onClick();
  assert.equal(props.onSaveSlot.mock.callCount(), 0);
  assert.match(text(sheet()), /跳过 · 已有草稿/);
  const submit = button(sheet(), "确认复制 1 餐");
  browser.onLine = false;
  assert.equal(button(sheet(), "确认复制 1 餐").disabled, true);
  submit.onClick();
  await Promise.resolve();
  assert.equal(props.onSaveSlot.mock.callCount(), 0);
  browser.onLine = true;
  button(sheet(), "确认复制 1 餐").onClick();
  await new Promise(setImmediate);
  assert.deepEqual(props.onSaveSlot.mock.calls[0].arguments[0], {
    date: day(8), slot: 3, items: [line("1")], rev: 0, reqId: "1",
  });
  assert.match(text(sheet()), /已复制 1 餐 · 跳过 1 餐/);
  button(sheet(), "查看下周").onClick();
  assert.equal(button(week(), "下周")["aria-pressed"], true);
  assert.doesNotMatch(text(week()), /复制本周到下周/);
  assert.equal(props.onConfirmSlot.mock.callCount(), 0);
});

test("下周预览不受餐别筛选影响，连点不并发，跳过有变化的草稿，重试只发失败餐", async (t) => {
  const plans = [draft(0, 4), draft(5, 1), draft(5, 2), draft(5, 3), draft(5, 4, [line("missing")])];
  const { props, week, sheet } = view(t, plans);
  button(week(), "下周").onClick();
  button(week(), "晚餐").onClick();
  button(week(), "整周预览确认").onClick();
  assert.match(text(sheet()), /逐餐提交.*跳过 · 含已下架的菜/);
  assert.equal(props.onConfirmSlot.mock.callCount(), 0);
  const first = Promise.withResolvers();
  props.onConfirmSlot.mock.mockImplementationOnce(() => first.promise);
  const submit = button(sheet(), "确认下单 3 餐");
  submit.onClick();
  submit.onClick();
  assert.equal(props.onConfirmSlot.mock.callCount(), 1);
  props.planSlots = plans.map((p) => p.slot === 2 ? { ...p, rev: 4 } : p);
  assert.equal(button(sheet(), "取消").disabled, true);
  first.resolve({ ok: false, reason: "请重试" });
  await new Promise(setImmediate);
  assert.match(text(sheet()), /草稿已变更.*已下单 1 餐 · 跳过 2 餐 · 待重试 1 餐/);
  button(sheet(), "重试这餐").onClick();
  await new Promise(setImmediate);
  assert.match(text(sheet()), /已下单 2 餐 · 跳过 2 餐/);
  assert.doesNotMatch(text(sheet()), /重试这餐/);
  assert.deepEqual(props.onConfirmSlot.mock.calls.map((c) => c.arguments[0]), [
    { slotId: plans[1].id, rev: 3, reqId: "1" },
    { slotId: plans[3].id, rev: 3, reqId: "3" },
    { slotId: plans[1].id, rev: 3, reqId: "1" },
  ]);
  assert.equal(props.onConfirmed.mock.callCount(), 0);
});
