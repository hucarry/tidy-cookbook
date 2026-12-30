import assert from "node:assert/strict";
import test from "node:test";
import { PROTOCOL_VERSION } from "../src/lib/protocol.ts";
import { cartStore, date, kitchen, line, load, syncClient } from "./meal-test-utils.mjs";

const pull = { type: "pull" };
const create = { type: "savePlan", reqId: "new", date, slot: 4, rev: 0, items: [line("1", 2)] };
const ref = (plan) => ({ slotId: plan.id, rev: plan.rev });
const confirm = (plan, args = {}) => ({ type: "confirmPlan", reqId: "confirm", ...ref(plan), ...args });
const lunch = { id: "lunch", rev: 1 };

async function draft({ send, messages }, args = {}) {
  const op = { ...create, ...args };
  const ack = await send(op);
  assert.equal(ack.ok, true, ack.reason);
  assert.deepEqual(messages.map((m) => m.type), ["snapshot", "ack"]);
  assert.equal(messages[0].seq, ack.seq);
  return messages[0].planSlots.find((p) => p.date === op.date && p.slot === op.slot);
}

test("v4 连接只能收到刷新提示，休眠遗留的旧连接也不接收 v5 广播", async (t) => {
  const k = kitchen(t);
  assert.equal(PROTOCOL_VERSION, 5);
  assert.deepEqual(await k.send(pull, "owner", 3), { type: "reload" });
  assert.deepEqual(await k.send(create, "guest", 4), { type: "reload" });
  assert.deepEqual((await k.send(pull)).planSlots, []);
  k.peer.deserializeAttachment = () => ({ v: 4 });
  await draft(k);
  assert.deepEqual(JSON.parse(k.peer.send.mock.calls[0].arguments[0]), { type: "reload" });
});

test("新建、覆盖、删除只改草稿，版本冲突和同号重试不覆盖新内容", async (t) => {
  const k = kitchen(t);
  const baseline = await k.send(pull);
  const meta = { ...line("2"), note: "少盐", options: "微辣" };
  const first = await draft(k, { items: [meta, line("1"), line("1", 2)] });
  assert.deepEqual(first.items, [meta, line("1", 3)]);
  assert.equal(first.updatedById, "u");
  assert.equal(first.updatedAt, Date.now());
  assert.equal(first.rev, 1);
  assert.equal((await k.send({ ...create, reqId: "duplicate" })).code, "conflict");
  const edit = { ...create, ...ref(first), reqId: "edit", items: [line("2", 3)] };
  const second = await draft(k, edit);
  assert.equal(second.id, first.id);
  assert.equal(second.rev, 2);
  assert.deepEqual(second.items, edit.items);
  for (const items of [[], [line("1")]]) {
    assert.equal((await k.send({ ...edit, reqId: "stale", items })).code, "conflict");
  }
  assert.equal((await k.send(create)).ok, true);
  assert.deepEqual(k.messages[0].planSlots, [second]);
  const del = { ...edit, ...ref(second), reqId: "del", items: [] };
  assert.equal((await k.send(del)).ok, true);
  assert.equal(k.sql.prepare("SELECT COUNT(*) AS n FROM plan_item").get().n, 0);
  assert.deepEqual(k.messages[0], { ...baseline, seq: baseline.seq + 3 });
  const recreated = await draft(k, { reqId: "again" });
  assert.notEqual(recreated.id, first.id);
  assert.equal((await k.send({ ...edit, reqId: "aba" })).code, "conflict");
  assert.equal((await k.send(confirm(first))).code, "not_found");
  assert.equal((await k.send(del)).ok, true);
  assert.deepEqual(k.messages[0].planSlots, [recreated]);
});

test("拒绝无效日期、餐次、版本、菜品、份数和超出下周日的草稿", async (t) => {
  const k = kitchen(t);
  for (const invalid of [
    { date: "2026-12-32" }, { date: "2027-01-11" }, { slot: 5 }, { rev: -1 },
    { items: [] }, { items: [line("missing")] }, { items: [line("1", 0)] },
    { items: [line("1", 1.5)] }, { items: [line("1", Number.MAX_SAFE_INTEGER), line("1")] },
    { items: [{ ...line("1"), note: 1 }] }, { items: [{ ...line("1"), options: [] }] },
  ]) assert.equal((await k.send({ ...create, ...invalid })).code, "invalid");
  assert.equal(k.peer.send.mock.callCount(), 0);
  assert.equal(k.sql.prepare("SELECT COUNT(*) AS n FROM op_seen").get().n, 0);
  await draft(k, { date: "2027-01-10" });
});

test("快照只含本厨房的本周一至下周日，跨年周一北京时间 04:00 滚动", async (t) => {
  const k = kitchen(t);
  k.sql.exec(`
    INSERT INTO plan_slot VALUES
      ('other','other','2027-01-03',3,1,'u',1), ('old','main','2026-12-27',4,1,'u',1),
      ('sun','main','2027-01-10',4,1,'u',1), ('mon','main','2026-12-28',1,1,'u',1),
      ('next','main','2027-01-11',1,1,'u',1), ('early','main','2027-01-10',1,1,'u',1);
    INSERT INTO plan_item (slot_id, dish_id, qty) SELECT id, '1', 1 FROM plan_slot;
  `);
  Date.now.mock.mockImplementation(() => Date.parse("2027-01-04T03:59:59+08:00"));
  const sunday = await k.send(pull);
  assert.equal(sunday.today, "2027-01-03");
  assert.deepEqual(sunday.planSlots.map((p) => p.id), ["mon", "early", "sun"]);
  assert.equal((await k.send(confirm({ id: "other", rev: 1 }))).code, "not_found");
  Date.now.mock.mockImplementation(() => Date.parse("2027-01-04T04:00:00+08:00"));
  const monday = await k.send(pull);
  assert.equal(monday.today, "2027-01-04");
  assert.deepEqual(monday.planSlots.map((p) => p.id), ["early", "sun", "next"]);
  assert.ok(monday.seq > sunday.seq);
});

test("以服务端饭点为准，主人和访客都不能确认过期餐，草稿保留", async (t) => {
  const k = kitchen(t);
  const plan = await draft(k, { slot: 2 });
  const night = await draft(k, { reqId: "night" });
  Date.now.mock.mockImplementation(() => Date.parse(date + "T14:00:00+08:00"));
  for (const role of ["guest", "owner"]) {
    assert.equal((await k.send(confirm(plan, { mergeTarget: lunch }), role)).code, "expired");
    assert.equal((await k.send({ ...create, reqId: "late", slot: 1 }, role)).code, "expired");
  }
  Date.now.mock.mockImplementation(() => Date.parse("2026-12-31T04:00:00+08:00"));
  assert.equal((await k.send(confirm(night), "owner")).code, "expired");
  assert.deepEqual(k.messages.map((m) => m.type), ["snapshot", "ack"]);
  assert.equal(k.messages[0].today, "2026-12-31");
  assert.deepEqual(k.messages[0].planSlots, [plan, night]);
  assert.deepEqual(JSON.parse(k.peer.send.mock.calls.at(-1).arguments[0]), k.messages[0]);
});

test("宵夜到次日 04:00 前仍可确认；服务端只消费持久化明细，不扣点菜单", async (t) => {
  const k = kitchen(t);
  const plan = await draft(k, { items: [line("2"), line("1", 3)] });
  Date.now.mock.mockImplementation(() => Date.parse("2026-12-31T03:59:59+08:00"));
  const before = await k.send(pull);
  const op = confirm(plan, { date: "2027-01-10", slot: 1, items: [line("1", 99)] });
  const ack = await k.send(op);
  assert.equal(ack.ok, true, ack.reason);
  const [snapshot] = k.messages;
  assert.deepEqual(k.messages.map((m) => m.type), ["snapshot", "ack"]);
  assert.deepEqual(JSON.parse(k.peer.send.mock.calls.at(-1).arguments[0]), snapshot);
  assert.equal(ack.seq, snapshot.seq);
  assert.deepEqual(snapshot.planSlots, []);
  assert.deepEqual(snapshot.items, before.items);
  assert.deepEqual(snapshot.bought, before.bought);
  assert.deepEqual(snapshot.stats, { 1: 3, 2: 1 });
  const meal = snapshot.meals.find((m) => m.id === ack.mealId);
  assert.equal(meal.mealDate, date);
  assert.equal(meal.slot, 4);
  assert.equal(meal.rev, 1);
  assert.deepEqual(meal.items, plan.items.map((i) => ({ ...i, addedById: "u", addedBy: null })));
  assert.equal(k.sql.prepare("SELECT COUNT(*) AS n FROM plan_item").get().n, 0);
  k.restart();
  assert.deepEqual(await k.send(op), ack);
  assert.deepEqual(k.messages[0], snapshot);
  assert.equal(k.peer.send.mock.callCount(), 2);
});

test("同餐默认跳过，只能显式合入最早单的指定版本，只清加量涉及的旧勾选", async (t) => {
  const k = kitchen(t);
  k.sql.exec(`
    INSERT INTO meal VALUES ('later','main','u',2,'${date}',2,1,2), ('z','main','u',1,'${date}',2,1,1);
    INSERT INTO meal_item VALUES ('later','1',3,'u'), ('z','2',3,'u');
    UPDATE meal_item SET added_by = 'first' WHERE meal_id = 'lunch' AND dish_id = '1';
    INSERT INTO dish_stat VALUES ('main','1',5), ('main','2',6);
  `);
  const plan = await draft(k, { slot: 2 });
  const before = await k.send(pull);
  assert.equal((await k.send(confirm(plan))).code, "occupied");
  for (const mergeTarget of [{ ...lunch, rev: 0 }, { id: "later", rev: 1 }, { id: "z", rev: 1 }]) {
    assert.equal((await k.send(confirm(plan, { mergeTarget }))).code, "conflict");
  }
  assert.equal((await k.send(confirm(plan, { mergeTarget: true }))).code, "invalid");
  assert.equal((await k.send(confirm(plan, { rev: 2, mergeTarget: lunch }))).code, "conflict");
  assert.deepEqual(await k.send(pull), before);
  assert.equal(k.peer.send.mock.callCount(), 1);
  const ack = await k.send(confirm(plan, { mergeTarget: lunch }));
  assert.equal(ack.mealId, lunch.id);
  const [after] = k.messages;
  const rest = (snap) => snap.meals.filter((m) => m.id !== lunch.id);
  assert.deepEqual(rest(after), rest(before));
  const merged = after.meals.find((m) => m.id === lunch.id);
  assert.equal(merged.rev, 2);
  assert.deepEqual(merged.items.map((i) => [i.dishId, i.qty, i.addedById]), [["1", 3, "first"], ["2", 2, "u"]]);
  assert.deepEqual(after.stats, { 1: 7, 2: 6 });
  assert.deepEqual(after.planSlots, []);
  assert.deepEqual(k.marks("lunch"), ["蛋"]);
  assert.deepEqual(new Set(k.marks("dinner")), new Set(["蛋", "盐"]));
  assert.deepEqual(after.items, before.items);
});

test("目标改版、删除或同餐重建均拒绝旧合并意图，不能回退为新单", async (t) => {
  const k = kitchen(t);
  const plan = await draft(k, { slot: 2 });
  const op = confirm(plan, { mergeTarget: lunch });
  assert.equal((await k.send({
    type: "saveMeal", mealId: lunch.id, reqId: "edit", rev: 1, date, slot: 2, items: [line("1")],
  })).ok, true);
  assert.equal((await k.send(op)).code, "conflict");
  assert.equal((await k.send({ type: "deleteMeal", reqId: "del", mealId: lunch.id })).ok, true);
  assert.equal((await k.send(op)).code, "conflict");
  assert.equal((await k.send({
    type: "placeOrder", reqId: "replace", date, slot: 2, items: [line("1")],
  })).ok, true);
  assert.equal((await k.send(op)).code, "conflict");
  assert.deepEqual((await k.send(pull)).planSlots, [plan]);
});

test("同一队列里先保存后确认，旧确认不能消费新版本；合并兼容历史订单 rev=0", async (t) => {
  const k = kitchen(t);
  k.sql.exec("UPDATE meal SET rev = 0 WHERE id = 'lunch'");
  const plan = await draft(k, { slot: 2 });
  const mergeTarget = { ...lunch, rev: 0 };
  const edit = { ...create, ...ref(plan), slot: 2, reqId: "edit", items: [line("2")] };
  k.messages.length = 0;
  await Promise.all([
    k.room.webSocketMessage(k.peer, JSON.stringify(edit)),
    k.room.webSocketMessage(k.ws, JSON.stringify(confirm(plan, { mergeTarget }))),
  ]);
  const [changed, stale] = k.messages;
  assert.equal(stale.code, "conflict");
  const next = changed.planSlots[0];
  assert.equal(next.rev, 2);
  assert.equal(next.updatedById, "peer");
  assert.deepEqual(next.items, edit.items);
  assert.equal((await k.send(confirm(next, { mergeTarget, reqId: "updated" }))).mealId, lunch.id);
  assert.deepEqual(k.messages[0].stats, { 2: 1 });
  assert.equal(k.messages[0].meals.find((m) => m.id === lunch.id).rev, 1);
});

test("两个设备不同请求号同时合并，只有一个消费成功，同号重试只补快照和回执", async (t) => {
  const k = kitchen(t);
  const plan = await draft(k, { slot: 2 });
  const op = confirm(plan, { mergeTarget: lunch });
  k.messages.length = 0;
  k.peer.send.mock.resetCalls();
  await Promise.all([
    k.room.webSocketMessage(k.ws, JSON.stringify(op)),
    k.room.webSocketMessage(k.peer, JSON.stringify({ ...op, reqId: "peer-confirm" })),
  ]);
  const peer = k.peer.send.mock.calls.map((c) => JSON.parse(c.arguments[0]));
  const [after, ack] = k.messages;
  assert.equal(ack.ok, true);
  assert.deepEqual(peer[0], after);
  assert.equal(peer[1].code, "not_found");
  assert.equal(peer[1].reqId, "peer-confirm");
  assert.equal(after.meals.find((m) => m.id === lunch.id).items[0].qty, 3);
  assert.deepEqual(after.stats, { 1: 2 });
  assert.equal(k.sql.prepare("SELECT COUNT(*) AS n FROM op_seen WHERE meal_id = 'lunch'").get().n, 1);
  assert.deepEqual(await k.send(op), ack);
  assert.deepEqual(k.messages[0], after);
  assert.equal(k.peer.send.mock.callCount(), 2);
});

test("消费草稿时最后一条 SQL 失败，订单、勾选、销量和去重记录一起回滚", async (t) => {
  const k = kitchen(t);
  const plan = await draft(k, { slot: 2 });
  const before = await k.send(pull);
  const op = confirm(plan, { mergeTarget: lunch });
  t.mock.method(console, "error", () => {});
  k.sql.exec(`
    CREATE TRIGGER fail_consume BEFORE DELETE ON plan_slot
    BEGIN SELECT RAISE(ABORT, 'test rollback'); END;
  `);
  const failed = await k.send(op);
  assert.equal(failed.ok, false);
  assert.equal(failed.code, undefined);
  assert.equal(k.peer.send.mock.callCount(), 1);
  assert.equal(k.sql.prepare("SELECT 1 FROM op_seen WHERE op_id = ?").get(op.reqId), undefined);
  const restored = await k.send(pull);
  assert.deepEqual(restored, { ...before, seq: restored.seq });
  k.sql.exec("DROP TRIGGER fail_consume");
  assert.equal((await k.send(op)).ok, true);
  assert.deepEqual(k.messages[0].stats, { 1: 2 });
});

test("快照外的草稿或目标被更新时 D1 批次也无法越过版本检查", async (t) => {
  const k = kitchen(t);
  const plan = await draft(k, { slot: 2 });
  const op = confirm(plan, { mergeTarget: lunch });
  t.mock.method(console, "error", () => {});
  k.sql.exec("UPDATE meal SET rev = 2 WHERE id = 'lunch'");
  assert.equal((await k.send(op)).ok, false);
  assert.equal((await k.send(op)).code, "conflict");
  k.sql.exec("UPDATE plan_slot SET rev = 2");
  const next = { ...op, mergeTarget: { ...lunch, rev: 2 } };
  assert.equal((await k.send(next)).ok, false);
  assert.equal((await k.send(next)).code, "conflict");
  const after = await k.send(pull);
  assert.deepEqual(after.stats, {});
  assert.equal(after.planSlots[0].rev, 2);
  assert.equal(after.meals.find((m) => m.id === lunch.id).items[0].qty, 1);
});

test("提交后重读失败，休眠后同号重试先向双端补广播，不再加份", async (t) => {
  const k = kitchen(t);
  const op = confirm(await draft(k, { slot: 2 }), { mergeTarget: lunch });
  t.mock.method(console, "error", () => {});
  t.mock.method(k.room, "reload", async () => { throw Error("offline"); }, { times: 1 });
  const failed = await k.send(op);
  assert.equal(failed.ok, false);
  assert.equal(failed.code, undefined);
  assert.match(failed.reason, /已写入/);
  assert.equal(k.peer.send.mock.callCount(), 1);
  k.restart();
  const ack = await k.send(op);
  assert.equal(ack.mealId, lunch.id);
  assert.deepEqual(k.messages.map((m) => m.type), ["snapshot", "ack"]);
  assert.deepEqual(JSON.parse(k.peer.send.mock.calls.at(-1).arguments[0]), k.messages[0]);
  assert.deepEqual(k.messages[0].planSlots, []);
  assert.deepEqual(k.messages[0].stats, { 1: 2 });
  assert.equal(k.messages[0].meals.find((m) => m.id === lunch.id).items[0].qty, 3);
});

test("本地旧缓存补空计划并保留待发勾选，新快照的计划可恢复", () => {
  let config;
  const { useCart } = cartStore({ role: "guest" }, (init, opts) => {
    config = opts;
    return init;
  });
  const buyQueue = [{ type: "buy", reqId: "job", name: "盐", done: true, mealIds: ["meal"] }];
  const current = useCart.getState();
  const previous = config.merge({ buyQueue }, current);
  assert.deepEqual(previous.planSlots, []);
  assert.deepEqual(previous.buyQueue, [{ ...buyQueue[0], demand: {} }]);
  const planSlots = [{ id: "p", rev: 1, date, slot: 4, items: [line("2")] }];
  const saved = config.partialize({ ...previous, planSlots });
  assert.deepEqual(config.merge(saved, current).planSlots, planSlots);
});

test("前端动作只在线发送，重连沿用 reqId，快照补齐才能确认，买菜差量不覆盖计划", async () => {
  const store = cartStore({ role: "guest" });
  const { sync, sockets } = syncClient(store);
  const { savePlanSlot, deletePlanSlot, confirmPlanSlot } = load("../src/lib/plan-actions.ts", { "./sync": sync });
  const state = store.useCart.getState;
  const args = { reqId: "new", date, slot: 4, rev: 0, items: [line("1", 2)] };
  assert.equal((await savePlanSlot(args)).ok, false);
  assert.deepEqual(state().planSlots, []);
  assert.ok(sockets[0].url.endsWith(`?v=${PROTOCOL_VERSION}`));
  sockets[0].open();
  const pending = savePlanSlot(args);
  assert.equal(savePlanSlot(args), pending);
  assert.deepEqual(sockets[0].ops, [create]);
  sockets[0].close();
  args.items[0].qty = 9; // 断线时又改了输入框，同一 reqId 应重发首次提交的两份。
  sync.connect();
  const ws = sockets[1];
  ws.open();
  assert.deepEqual(ws.ops, [create]);
  ws.receive({ type: "ack", reqId: "new", ok: true, seq: 2 });
  assert.deepEqual(ws.sent, ["new", "pull"]);
  const plan = { id: "plan", date, slot: 4, rev: 1, items: create.items };
  ws.receive({ type: "snapshot", seq: 2, planSlots: [plan] });
  assert.equal((await pending).ok, true);
  const slots = state().planSlots;
  assert.deepEqual(slots, [plan]);
  ws.receive({ type: "boughtDelta", seq: 3, mealIds: ["m"], name: "盐", done: true });
  assert.equal(state().planSlots, slots);
  const attempt = confirmPlanSlot({ reqId: "confirm", ...ref(plan), mergeTarget: lunch });
  assert.deepEqual(ws.ops.at(-1), confirm(plan, { mergeTarget: lunch }));
  ws.receive({ type: "ack", reqId: "confirm", ok: false, code: "conflict" });
  assert.equal((await attempt).code, "conflict");
  const del = deletePlanSlot({ reqId: "del", date, slot: 4, ...ref(plan) });
  assert.deepEqual(ws.ops.at(-1), { ...create, reqId: "del", ...ref(plan), items: [] });
  ws.receive({ type: "snapshot", seq: 4, planSlots: [] });
  ws.receive({ type: "ack", reqId: "del", ok: true, seq: 4 });
  assert.equal((await del).ok, true);
  assert.deepEqual(state().planSlots, []);
  sync.disconnect();
});
