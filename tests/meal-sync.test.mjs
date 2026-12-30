import assert from "node:assert/strict";
import test from "node:test";
import * as jsx from "react/jsx-runtime";
import * as mealTime from "../src/lib/meal-time.ts";
import * as protocol from "../src/lib/protocol.ts";
import { cartStore, date, kitchen, line, load, syncClient } from "./meal-test-utils.mjs";

function queuedBuy(snapshot, reqId, mealIds, name, done = true) {
  const { useCart } = cartStore({ role: "guest" });
  useCart.getState().applySnapshot(snapshot);
  useCart.getState().queueBuy({ type: "buy", reqId, mealIds, name, done });
  return useCart.getState().buyQueue[0];
}

test("访客不能乐观批删或重放旧版批删，单道移除仍可离线排队", () => {
  const me = { role: "guest" };
  const { useCart } = cartStore(me);
  const cart = useCart.getState();
  const items = [line("1"), line("2")];
  useCart.setState({ items });
  cart.removeMany(["1"]);
  cart.clear();
  assert.deepEqual(useCart.getState().items, items);
  assert.deepEqual(useCart.getState().outbox, []);
  useCart.setState({ inflight: [{ type: "removeMany", dishIds: ["1"] }], outbox: [{ type: "clear" }] });
  cart.remove("2");
  cart.requeueInflight();
  assert.deepEqual(cart.takeOutbox().map((op) => op.type), ["set"]);
  cart.applySnapshot({ items });
  assert.deepEqual(useCart.getState().items, [line("1")]);
  me.role = "owner";
  cart.removeMany(["1"]);
  assert.deepEqual(cart.takeOutbox().map((op) => op.type), ["removeMany"]);
});

test("离线勾选首连只发一次，重连各发一次，丢弃旧连接的快照、回执和拒绝", async (t) => {
  const cart = {
    buyQueue: [{ type: "buy", reqId: "a", mealIds: ["m"], name: "盐", done: true }],
    requeueInflight() {},
    takeOutbox: () => [],
    applySnapshot: t.mock.fn(),
    onDenied: t.mock.fn(),
    settleBuy: t.mock.fn(),
  };
  const { sync, sockets } = syncClient({ useCart: { getState: () => cart }, setOpSink() {} });
  const [old] = sockets;
  old.open();
  assert.deepEqual(old.sent, ["a"]);
  old.close();
  cart.buyQueue.push({ ...cart.buyQueue[0], name: "姜", reqId: "b" });
  sync.connect();
  const current = sockets[1];
  old.open();
  assert.equal(sync.getSyncStatus(), "connecting");
  current.open();
  assert.deepEqual(current.sent, ["a", "b"]);
  old.receive({ type: "snapshot", seq: 100 });
  old.receive({ type: "denied" });
  old.receive({ type: "ack", reqId: "a", ok: true });
  await Promise.resolve();
  assert.equal(cart.onDenied.mock.callCount(), 0);
  assert.equal(cart.applySnapshot.mock.callCount(), 0);
  assert.equal(cart.settleBuy.mock.callCount(), 0);
  current.receive({ type: "snapshot", seq: 1 });
  current.receive({ type: "ack", reqId: "a", ok: true });
  current.receive({ type: "ack", reqId: "b", ok: true });
  await Promise.resolve();
  assert.equal(cart.applySnapshot.mock.callCount(), 1);
  assert.deepEqual(cart.settleBuy.mock.calls.map((c) => c.arguments[0]), ["a", "b"]);
  const request = sync.request(order);
  current.receive({ type: "ack", reqId: order.reqId, ok: false });
  assert.equal((await request).ok, false);
  assert.deepEqual(current.sent, ["a", "b", order.reqId, "pull"]);
  sync.disconnect();
});

test("重连沿用点菜单 ID，快照不确认操作，拒绝只撤销对应操作", (t) => {
  const store = cartStore({ role: "owner" });
  const state = store.useCart.getState;
  const denied = t.mock.fn();
  state().setOnDenied(denied);
  state().add("1", 2);
  state().add("2");
  const [a, b] = state().outbox;
  const { sync, sockets } = syncClient(store);
  sockets[0].open();
  sockets[0].close();
  sync.connect();
  const ws = sockets[1];
  ws.open();
  assert.deepEqual(ws.sent, [a.opId, b.opId]);
  sockets[0].receive({ type: "reject", opId: a.opId, reason: "旧连接" });
  ws.receive({ type: "snapshot", seq: 7, items: [line("1", 2), line("3", 4)] });
  assert.deepEqual(state().inflight, [a, b]);
  assert.equal(state().qtyOf("1"), 2); // 首份快照可能已包含 a，不能再加成 4。
  assert.equal(state().qtyOf("2"), 1);
  assert.equal(state().qtyOf("3"), 4); // 其他菜照常同步。
  ws.receive({ type: "snapshot", seq: 8, items: [line("1", 3), line("2")] });
  ws.receive({ type: "reject", opId: a.opId, code: "invalid", reason: "拒绝" });
  ws.receive({ type: "reject", opId: a.opId, code: "invalid", reason: "重复" });
  assert.equal(denied.mock.callCount(), 1);
  assert.deepEqual(state().inflight, [b]);
  assert.equal(state().qtyOf("1"), 3);
  ws.receive({ type: "ack", opId: b.opId, ok: true, seq: 8 });
  assert.deepEqual(state().inflight, []);
  assert.deepEqual(state().retryIds, []);
  assert.equal(state().qtyOf("2"), 1);
  sync.disconnect();
});

test("勾选差量保留本地队列，忽略过期消息，缺失序号时只拉一次并等快照后确认", async () => {
  const store = cartStore({ role: "guest" });
  const state = store.useCart.getState;
  const job = { type: "buy", reqId: "buy", mealIds: ["m"], name: "盐", done: true };
  const salt = { mealId: "m", name: "盐" };
  const egg = { mealId: "m", name: "蛋" };
  const initial = { items: [line("1")], meals: [{ id: "m", rev: 1, items: [line("1")] }], bought: [] };
  state().applySnapshot(initial);
  state().queueBuy(job);
  const [queued] = state().buyQueue;
  const { sync, sockets: [ws] } = syncClient(store);
  ws.open();
  ws.receive({ type: "snapshot", seq: 3, ...initial });
  const { items, stats, meals } = state();
  const delta = { type: "boughtDelta", seq: 4, mealIds: ["m"], name: "蛋", done: true };
  ws.receive(delta);
  ws.receive({ ...delta, done: false });
  ws.receive({ type: "snapshot", seq: 3, items: [], bought: [] });
  assert.deepEqual(state().serverBought, [egg]);
  assert.deepEqual(state().bought, [egg, salt]);
  assert.equal(state().items, items);
  assert.equal(state().stats, stats);
  assert.equal(state().meals, meals);
  ws.receive({ ...delta, seq: 6, done: false });
  ws.receive({ type: "ack", reqId: job.reqId, ok: true, seq: 6 });
  await Promise.resolve();
  assert.deepEqual(ws.sent, ["buy", "pull"]);
  assert.deepEqual(state().serverBought, [egg]);
  assert.deepEqual(state().buyQueue, [queued]);
  ws.receive({ type: "snapshot", seq: 6, bought: [salt] });
  await Promise.resolve();
  assert.deepEqual(state().buyQueue, []);
  assert.deepEqual(state().bought, [salt]);
  sync.disconnect();
});

function deleteCard(t, request, cart = { today: date }) {
  let status = "online", confirm;
  const sync = { request, getSyncStatus: () => status, useSyncStatus: () => status };
  const history = { removeFromCache: t.mock.fn(), invalidateAll: t.mock.fn() };
  const actions = load("../src/lib/meal-actions.ts", {
    "./sync": sync,
    "./protocol": protocol,
    "./history-store": { useHistory: { getState: () => history } },
    "./store": { useCart: { getState: () => cart } },
  });
  const toast = t.mock.fn();
  const { MealCardActions } = load("../src/components/meal-card-actions.tsx", {
    "react/jsx-runtime": jsx,
    "@phosphor-icons/react": { PencilSimple: "i", Trash: "i" },
    "@/lib/sync": sync, "@/lib/meal-actions": actions,
    "@/lib/confirm-store": { useConfirm: () => (opts) => { confirm = opts.onConfirm; } },
    sonner: { toast },
  });
  const onDelete = t.mock.fn(async () => true);
  const remove = (meal) => MealCardActions({ meal, title: "午餐", onDelete }).props.children[1].props;
  return { remove, confirm: () => confirm(), setStatus: (s) => { status = s; }, onDelete, toast, actions, history };
}

test("订单卡片离线禁删，确认框打开后掉线也不执行删除", (t) => {
  const request = t.mock.fn();
  const card = deleteCard(t, request);
  const meal = { id: "lunch", mealDate: date, slot: 2, rev: 1 };
  card.setStatus("offline");
  assert.equal(card.remove(meal).disabled, true);
  card.setStatus("online");
  assert.equal(card.remove(meal).disabled, false);
  card.remove(meal).onClick();
  card.setStatus("offline");
  card.confirm();
  assert.equal(card.onDelete.mock.callCount(), 0);
  assert.equal(request.mock.callCount(), 0);
});

const order = { type: "placeOrder", reqId: "order", date, slot: 2, items: [line("1")] };
const save = { type: "saveMeal", reqId: "save", mealId: "lunch", rev: 1, date, slot: 2 };

test("删除确认锁定打开时的版本，他人改单后旧确认返回冲突，重新确认才删除", async (t) => {
  const { send, marks, restart } = kitchen(t);
  const cart = await send({ type: "pull" });
  const lunch = () => cart.meals.find((m) => m.id === "lunch");
  const request = t.mock.fn((op) => send(op));
  const card = deleteCard(t, request, cart);
  card.remove(lunch()).onClick();
  assert.equal((await send({ ...save, items: [line("1", 2), line("2")] })).ok, true);
  Object.assign(cart, await send({ type: "pull" }));
  assert.equal(lunch().rev, 2);
  const bought = marks("lunch");
  await card.confirm();
  assert.equal(card.onDelete.mock.callCount(), 0);
  const [first] = request.mock.calls;
  const { reqId, ...op } = first.arguments[0];
  assert.ok(reqId);
  assert.deepEqual(op, { type: "saveMeal", mealId: "lunch", date, slot: 2, rev: 1, items: [] });
  assert.equal((await first.result).code, "conflict");
  restart();
  assert.deepEqual((await send({ type: "pull" })).meals, cart.meals);
  assert.deepEqual(marks("lunch"), bought);
  assert.match(card.toast.mock.calls.at(-1).arguments[0], /已被修改/);

  card.remove(lunch()).onClick();
  await card.confirm();
  assert.equal(request.mock.callCount(), 2);
  assert.equal(request.mock.calls[1].arguments[0].rev, 2);
  assert.equal((await request.mock.calls[1].result).ok, true);
  assert.equal((await send({ type: "pull" })).meals.some((m) => m.id === "lunch"), false);
  assert.deepEqual(marks("lunch"), []);
});

test("缺少版本时不发请求，历史订单冲突只刷新，确认成功才移出缓存", async (t) => {
  const meal = { id: "past", mealDate: "2026-12-29", slot: 2, rev: 1 };
  const request = t.mock.fn(async (op) => op.rev === 2 ? { ok: true } : { ok: false, code: "conflict" });
  const { actions, history } = deleteCard(t, request, { today: date, meals: [{ ...meal, rev: 2 }] });
  assert.equal((await actions.deleteMeal({ mealId: meal.id, date: meal.mealDate })).ok, false);
  assert.equal(request.mock.callCount(), 0);
  assert.equal((await actions.deleteMeal(meal)).code, "conflict");
  assert.equal(history.invalidateAll.mock.callCount(), 1);
  assert.equal(history.removeFromCache.mock.callCount(), 0);
  assert.equal((await actions.deleteMeal({ ...meal, rev: 2 })).ok, true);
  assert.deepEqual(history.removeFromCache.mock.calls[0].arguments, [meal.id]);
});

test("同一菜品快照重试复用请求号，换日期或餐次分配新号", async () => {
  let pick, submit, seq = 0;
  const sent = [];
  const ref = { current: new Map() };
  const cart = { today: date, meals: [], items: order.items };
  const useCart = Object.assign((select) => select(cart), { getState: () => cart });
  const { OrderConfirmSheet } = load("../src/components/order-confirm-sheet.tsx", {
    "react/jsx-runtime": jsx,
    react: {
      useRef: () => ref,
      useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    },
    "@/lib/meal-time": { ...mealTime, defaultPick: () => pick },
    "@/lib/meal-actions": {
      newReqId: () => String(++seq),
      placeOrder: async (op) => { sent.push(op.reqId); return { ok: false }; },
    },
    "@/lib/use-guard": { useGuard: (handler) => (submit = handler) },
    "@/lib/store": { useCart }, "@/lib/auth-store": { useAuth: () => true },
    "@/lib/sync": { useSyncStatus: () => "online" }, "@/lib/use-meals": { useMinuteClock: Date.now },
    "@/lib/utils": { cn() {} }, "@/lib/ui": { ui: {} }, "@/data/dishes": { getDish() {} },
    sonner: { toast() {} }, vaul: { Drawer: {} }, "./meal-picker": {}, "@phosphor-icons/react": {},
  });
  for (pick of [order, order, { ...order, slot: 3 }, { ...order, date: "2026-12-31" }, order]) {
    OrderConfirmSheet({ open: true, dishIds: ["1"] });
    await submit();
  }
  assert.deepEqual(sent, ["1", "1", "2", "3", "1"]);
});

test("访客不能批删、清空、补录或修改已过饭点的餐，也不能把午餐并入早餐", async (t) => {
  const { send, messages } = kitchen(t);
  const remove = { type: "removeMany", opId: "remove", dishIds: ["1"] };
  for (const op of [remove, { type: "clear", opId: "clear" }]) {
    const rejection = await send(op);
    assert.equal(rejection.type, "reject");
    assert.equal(rejection.code, "forbidden");
    assert.equal(rejection.opId, op.opId);
  }
  assert.equal((await send(remove, "owner")).opId, remove.opId);
  assert.equal(messages[0].items.length, 0);
  const del = { type: "deleteMeal", mealId: "breakfast", reqId: "delete" };
  for (const op of [del, { ...order, slot: 1 }, { ...save, mealId: "breakfast", items: [] },
    { ...save, mealId: "breakfast", items: [line("1")] }, { ...save, slot: 1, items: [line("1")] }]) {
    assert.equal((await send(op)).code, "forbidden");
  }
  assert.equal((await send(del, "owner")).ok, true);
});

test("点菜单只向发起方回执，休眠后同号重放不覆盖后续写入，快照序号不倒退", async (t) => {
  const { send, messages, peer, restart } = kitchen(t);
  const first = { type: "set", opId: "a", dishId: "1", qty: 2, ts: 1 };
  assert.equal((await send(first, "guest", 2)).type, "reload");
  assert.equal((await send({ ...first, opId: undefined })).type, "denied");
  const before = await send({ type: "pull" });
  assert.equal((await send({ ...first, qty: 1.5 })).type, "reject");
  assert.equal(peer.send.mock.callCount(), 0);
  const ack = await send(first);
  assert.deepEqual(ack, { type: "ack", opId: "a", ok: true, seq: before.seq + 1 });
  assert.deepEqual(messages.map((m) => m.type), ["snapshot", "ack"]);
  assert.deepEqual(JSON.parse(peer.send.mock.calls[0].arguments[0]), messages[0]);
  const later = await send({ ...first, opId: "b", qty: 3 });
  assert.ok(later.seq > ack.seq);
  restart();
  const replay = await send(first);
  assert.equal(replay.opId, "a");
  assert.equal(replay.seq, later.seq);
  assert.equal(messages[0].items[0].qty, 3);
  assert.equal(peer.send.mock.callCount(), 2);
  assert.equal((await send({ type: "pull" })).seq, replay.seq);
});

test("点菜单写入失败按 ID 拒绝，不广播未提交的内容", async (t) => {
  const { send, DB, peer } = kitchen(t);
  const before = await send({ type: "pull" });
  t.mock.method(console, "error", () => {});
  t.mock.method(DB, "batch", () => { throw Error("offline"); }, { times: 1 });
  const rejected = await send({ type: "clear", opId: "failed" }, "owner");
  assert.equal(rejected.type, "reject");
  assert.equal(rejected.opId, "failed");
  assert.equal(peer.send.mock.callCount(), 0);
  assert.deepEqual((await send({ type: "pull" })).items, before.items);
});

test("两端从一份各加一份得到三份，自己的快照不重复叠加，丢回执休眠重发份数不变", async (t) => {
  const k = kitchen(t);
  const before = await k.send({ type: "pull" });
  const clients = [0, 1].map(() => {
    const store = cartStore({ role: "guest" });
    const state = store.useCart.getState;
    state().applySnapshot(before);
    state().add("1");
    const { sync, sockets: [ws] } = syncClient(store);
    ws.open();
    const [op] = ws.ops;
    assert.equal(op.type, "delta");
    assert.equal(op.delta, 1);
    assert.ok(op.opId);
    assert.equal(state().qtyOf("1"), 2);
    return { op, ws, sync, state };
  });
  const [a, b] = clients;
  assert.notEqual(a.op.opId, b.op.opId);
  k.messages.length = 0;
  await Promise.all([
    k.room.webSocketMessage(k.ws, JSON.stringify(a.op)),
    k.room.webSocketMessage(k.peer, JSON.stringify(b.op)),
  ]);
  const peerMessages = k.peer.send.mock.calls.map((call) => JSON.parse(call.arguments[0]));
  assert.deepEqual(k.messages.map((msg) => msg.type), ["snapshot", "ack", "snapshot"]);
  assert.deepEqual(peerMessages.map((msg) => msg.type), ["snapshot", "snapshot", "ack"]);
  assert.equal(k.messages[0].cartOpId, a.op.opId);
  assert.equal(peerMessages[0].cartOpId, undefined);
  assert.equal(peerMessages[1].cartOpId, b.op.opId);
  assert.equal(k.messages[2].cartOpId, undefined);
  a.ws.receive(k.messages[0]);
  assert.equal(a.state().qtyOf("1"), 2);
  b.ws.receive(peerMessages[0]);
  assert.equal(b.state().qtyOf("1"), 3);
  assert.deepEqual(b.state().inflight, [b.op]);
  a.ws.receive(k.messages[2]); // 丢弃第一端的独立 ack。
  b.ws.receive(peerMessages[1]);
  b.ws.receive(peerMessages[2]);
  for (const client of clients) {
    assert.equal(client.state().qtyOf("1"), 3);
    assert.deepEqual(client.state().inflight, []);
    client.sync.disconnect();
  }
  k.restart();
  assert.equal((await k.send(a.op)).ok, true);
  assert.equal(k.messages[0].items[0].qty, 3);
  assert.equal(k.messages[0].items[0].addedById, "u");
  assert.equal(k.messages[0].seq, peerMessages[1].seq);
});

test("点菜单减到零只扣本地看到的份数，重试不多扣，非法增量和溢出不会写入", async (t) => {
  const { send, messages, restart } = kitchen(t);
  const state = cartStore({ role: "guest" }).useCart.getState;
  state().applySnapshot(await send({ type: "pull" }));
  state().setQty("1", 0);
  assert.equal(state().qtyOf("1"), 0);
  const [minus] = state().takeOutbox();
  assert.equal(minus.type, "delta");
  assert.equal(minus.delta, -1);
  await send({ ...minus, opId: "other", delta: 2 });
  state().applySnapshot(messages[0]);
  assert.equal(state().qtyOf("1"), 2);
  assert.equal((await send(minus)).ok, true);
  state().applySnapshot(messages[0]);
  assert.equal(state().qtyOf("1"), 2);
  restart();
  await send(minus);
  assert.equal(messages[0].items[0].qty, 2);
  for (const delta of [0, 0.5, "1", null, Number.MAX_SAFE_INTEGER]) {
    assert.equal((await send({ ...minus, opId: "bad", delta })).code, "invalid");
  }
  assert.equal((await send({ type: "pull" })).items[0].qty, 2);
  assert.equal((await send({ ...minus, opId: "empty", delta: -3 })).ok, true);
  assert.deepEqual(messages[0].items, []);
});

test("旧版 set 与新增量按原顺序恢复，重连保留 ID，拒绝后按基线重算剩余增量", () => {
  let config;
  const { useCart } = cartStore({ role: "guest" }, (init, options) => { config = options; return init; });
  const state = useCart.getState;
  const legacy = { type: "set", dishId: "1", qty: 2, ts: 1 };
  useCart.setState(config.merge({ inflight: [legacy] }, state()));
  state().applySnapshot({ items: [line("1", 5)] });
  state().add("1");
  state().setQty("1", 2);
  const stored = JSON.parse(JSON.stringify(config.partialize(state())));
  useCart.setState(config.merge(stored, state()));
  state().requeueInflight();
  const ops = state().takeOutbox();
  assert.deepEqual(ops, [...stored.inflight, ...stored.outbox]);
  assert.deepEqual(ops.map((op) => op.type), ["set", "delta", "delta"]);
  assert.deepEqual(ops.slice(1).map((op) => op.delta), [1, -1]);
  assert.equal(new Set(ops.map((op) => op.opId)).size, 3);
  assert.equal(state().qtyOf("1"), 2);
  state().settleCart(ops[0].opId);
  assert.equal(state().qtyOf("1"), 5);
  state().settleCart(ops[2].opId);
  assert.equal(state().qtyOf("1"), 6);
  state().settleCart(ops[1].opId);
  assert.equal(state().qtyOf("1"), 5);
});

test("勾选只写一批并广播实际订单差量，同号重发不反转后续取消", async (t) => {
  const { send, room, messages, marks, peer, DB } = kitchen(t);
  const before = await send({ type: "pull" });
  const reload = t.mock.method(room, "reload");
  const batch = t.mock.method(DB, "batch");
  const buy = queuedBuy(before, "mark", ["breakfast", "dinner", "breakfast"], "肉");
  const ack = await send(buy);
  const delta = { type: "boughtDelta", seq: before.seq + 1, mealIds: ["breakfast"], name: "肉", done: true };
  assert.deepEqual(messages, [delta, { type: "ack", ok: true, reqId: "mark", seq: delta.seq }]);
  assert.deepEqual(JSON.parse(peer.send.mock.calls[0].arguments[0]), delta);
  assert.equal(batch.mock.callCount(), 1);
  assert.deepEqual(marks("breakfast"), ["肉"]);
  assert.deepEqual(new Set(marks("dinner")), new Set(["蛋", "盐"]));
  const after = await send({ type: "pull" });
  assert.deepEqual(after.bought, [...before.bought, { mealId: "breakfast", name: "肉" }]);
  assert.equal(after.seq, ack.seq);
  const undo = await send({ ...buy, reqId: "undo", done: false });
  assert.deepEqual(messages[0], { ...delta, seq: ack.seq + 1, done: false });
  assert.deepEqual(await send(buy), { ...ack, seq: undo.seq });
  assert.equal(messages.length, 1);
  assert.equal(peer.send.mock.callCount(), 2);
  assert.equal(reload.mock.callCount(), 0);
  assert.equal(batch.mock.callCount(), 2);
  assert.deepEqual(marks("breakfast"), []);
  assert.deepEqual((await send({ type: "pull" })).bought, before.bought);
});

test("同日休眠后差量序号连续，无变化的勾选只回执并去重", async (t) => {
  const { send, messages, marks, peer, restart } = kitchen(t);
  const before = await send({ type: "pull" });
  const buy = queuedBuy(before, "same", ["lunch", "dinner"], "盐");
  assert.equal((await send(buy)).seq, before.seq);
  assert.equal(messages.length, 1);
  assert.equal(peer.send.mock.callCount(), 0);
  restart();
  const undo = await send({ ...buy, reqId: "undo", done: false });
  assert.deepEqual(messages[0], {
    type: "boughtDelta", seq: before.seq + 1, name: "盐", mealIds: buy.mealIds, done: false,
  });
  assert.equal((await send(buy)).seq, undo.seq);
  assert.equal(peer.send.mock.callCount(), 1);
  assert.deepEqual(marks("lunch"), ["肉", "蛋"]);
  assert.deepEqual(marks("dinner"), ["蛋"]);
});

test("无效勾选与写入失败不发差量，同号重试仍可提交", async (t) => {
  const { send, marks, peer, DB } = kitchen(t);
  const before = await send({ type: "pull" });
  const buy = queuedBuy(before, "mark", ["breakfast"], "肉");
  assert.equal((await send({ ...buy, mealIds: ["missing"] })).code, "not_found");
  assert.equal((await send({ ...buy, name: "蛋" })).code, "invalid");
  t.mock.method(console, "error", () => {});
  t.mock.method(DB, "batch", () => { throw Error("offline"); }, { times: 1 });
  const failure = await send(buy);
  assert.equal(failure.ok, false);
  assert.equal(failure.code, undefined);
  assert.deepEqual(marks("breakfast"), []);
  assert.equal(peer.send.mock.callCount(), 0);
  const recovered = await send({ type: "pull" });
  assert.deepEqual(recovered.bought, before.bought);
  assert.equal(JSON.parse(peer.send.mock.calls[0].arguments[0]).type, "snapshot");
  assert.equal((await send(buy)).ok, true);
  assert.deepEqual(marks("breakfast"), ["肉"]);
});

test("合单后刷新失败不给成功回执，同号重试先恢复快照，份数只加一次", async (t) => {
  const { send, room, messages, marks, peer, restart } = kitchen(t);
  const before = await send({ type: "pull" });
  t.mock.method(console, "error", () => {});
  t.mock.method(room, "reload", async () => { throw Error("offline"); }, { times: 1 });
  const result = await send(order);
  assert.equal(result.ok, false);
  assert.equal(result.code, undefined);
  assert.match(result.reason, /已写入/);
  assert.deepEqual(marks("lunch"), ["蛋"]);
  assert.equal(peer.send.mock.callCount(), 0);
  restart();
  assert.equal((await send(order)).ok, true);
  assert.equal(peer.send.mock.callCount(), 1);
  assert.deepEqual(messages.map((m) => m.type), ["snapshot", "ack"]);
  assert.ok(messages[0].seq > before.seq);
  assert.deepEqual(messages[0].items, []);
  assert.equal(messages[0].stats["1"], 1);
  assert.equal(messages[0].meals.find((m) => m.id === "lunch").items[0].qty, 2);
});

test("等量换菜只清理加量的肉，盐少许总份数不变或减量时仍保留", async (t) => {
  const { send, marks } = kitchen(t);
  assert.equal((await send({ ...save, items: [line("1", 2), line("2")] })).ok, true);
  assert.deepEqual(marks("lunch"), ["盐", "蛋"]);
  assert.equal((await send({ ...save, reqId: "edit", rev: 2, items: [line("1", 2)] })).ok, true);
  assert.deepEqual(marks("lunch"), ["盐"]);
});

test("数字用量按单位累计，半勺两份可替代一勺，文字换数字或加量需重买", async (t) => {
  const { send, marks } = kitchen(t);
  assert.equal((await send({ ...save, items: [line("4")] })).ok, true);
  assert.deepEqual(marks("lunch"), ["肉"]);
  const snapshot = await send({ type: "pull" });
  const job = queuedBuy(snapshot, "buy", ["lunch"], "盐");
  assert.deepEqual(job.demand.lunch, { rev: 2, amounts: { "n:小勺": 1 } });
  assert.equal((await send(job)).ok, true);
  assert.equal((await send({ ...save, rev: 2, reqId: "same", items: [line("3", 2)] })).ok, true);
  assert.deepEqual(marks("lunch"), ["盐", "肉"]);
  assert.equal((await send({ ...save, rev: 3, reqId: "more", items: [line("3", 3)] })).ok, true);
  assert.deepEqual(marks("lunch"), []);
  assert.equal((await send({ ...job, reqId: "stale" })).code, "conflict");
  assert.deepEqual(marks("lunch"), []);
});

test("离线跨单勾选保留原始需求，一单加量后快照不再叠加，重连拒绝整次过期勾选", async (t) => {
  const { send, marks, sql } = kitchen(t);
  const ids = ["lunch", "dinner"];
  const before = await send({ type: "pull" });
  await send(queuedBuy(before, "undo", ids, "盐", false));
  const store = cartStore({ role: "guest" });
  const state = store.useCart.getState;
  state().applySnapshot(await send({ type: "pull" }));
  const { actions, sockets: [ws], sync } = syncClient(store);
  actions.buy(ids, "盐", true);
  const [old] = state().buyQueue;
  assert.deepEqual(old.demand, {
    lunch: { rev: 1, amounts: { "t:少许": 3 } },
    dinner: { rev: 1, amounts: { "t:少许": 1 } },
  });
  assert.equal(state().bought.filter((m) => m.name === "盐").length, 2);
  assert.equal((await send({ ...save, items: [line("1", 2), line("2", 2)] })).ok, true);
  ws.open();
  ws.receive(await send({ type: "pull" }));
  assert.deepEqual(ws.ops, [old]);
  assert.equal(state().bought.some((m) => m.name === "盐"), false);
  const result = await send(ws.ops[0]);
  assert.equal(result.code, "conflict");
  ws.receive(result);
  await Promise.resolve();
  assert.deepEqual(state().buyQueue, []);
  assert.equal(ws.sent.at(-1), "pull");
  assert.equal(sql.prepare("SELECT 1 FROM op_seen WHERE op_id = ?").get(old.reqId), undefined);
  assert.deepEqual(marks("lunch"), ["蛋"]);
  assert.deepEqual(marks("dinner"), ["蛋"]);
  sync.disconnect();
});

test("离线勾选遇到订单换菜或减量，仍可覆盖原单位需求时继续生效", async (t) => {
  const { send, marks } = kitchen(t);
  const before = await send({ type: "pull" });
  const salt = queuedBuy(before, "salt", ["lunch"], "盐");
  const egg = queuedBuy(before, "egg", ["lunch"], "蛋");
  for (const job of [salt, egg]) await send({ ...job, reqId: `undo-${job.reqId}`, done: false });
  await send({ ...save, items: [line("1", 2), line("2")] });
  for (const job of [salt, egg]) assert.equal((await send(job)).ok, true);
  assert.deepEqual(marks("lunch"), ["盐", "蛋"]);
});

test("旧版勾选只从同一份缓存恢复需求，缺少依据时不能套用以后收到的新版本", async (t) => {
  const { send, marks } = kitchen(t);
  const before = await send({ type: "pull" });
  const job = { type: "buy", reqId: "old", mealIds: ["breakfast"], name: "肉", done: true };
  let config;
  const { useCart } = cartStore({ role: "guest" }, (init, options) => { config = options; return init; });
  const restore = (data) => config.merge(data, useCart.getState());
  const cached = restore({ meals: before.meals, buyQueue: [job] });
  assert.deepEqual(cached.bought, [{ mealId: "breakfast", name: "肉" }]);
  assert.deepEqual(cached.buyQueue[0].demand, { breakfast: { rev: 1, amounts: { "n:g": 200 } } });
  const missing = restore({ buyQueue: [job] });
  assert.deepEqual(missing.bought, []);
  await send({ ...save, mealId: "breakfast", slot: 1, items: [line("1", 2)] }, "owner");
  const after = await send({ type: "pull" });
  for (const previous of [missing, cached]) {
    const restored = restore({ ...config.partialize(previous), meals: after.meals });
    assert.deepEqual(restored.buyQueue, previous.buyQueue);
    assert.deepEqual(restored.bought, []);
    assert.equal((await send(restored.buyQueue[0])).code, "conflict");
  }
  assert.equal((await send(job)).code, "conflict");
  assert.deepEqual(marks("breakfast"), []);
  assert.equal((await send(queuedBuy(after, "fresh", job.mealIds, job.name))).ok, true);
  assert.deepEqual(marks("breakfast"), ["肉"]);
});

test("迁单合并清掉双方共享的旧勾选，保留各自独有且未加量的勾选", async (t) => {
  const { send, marks } = kitchen(t);
  const mergeTarget = { id: "dinner", rev: 1 };
  assert.equal((await send({ ...save, slot: 3, items: [line("1")], mergeTarget })).mealId, "dinner");
  assert.deepEqual(marks("lunch"), []);
  assert.deepEqual(marks("dinner"), ["肉", "蛋"]);
});

test("迁单要求目标编号及版本，旧快照、未预期的占位和消失的目标均不覆盖订单", async (t) => {
  const { send, marks, sql } = kitchen(t);
  const cart = await send({ type: "pull" });
  const request = t.mock.fn((op) => send(op));
  const { actions } = deleteCard(t, request, cart);
  const move = { ...save, slot: 3, items: [line("1")] };
  const dinner = { id: "dinner", rev: 1 };
  assert.equal((await send(move)).code, "conflict");
  assert.equal((await send({ ...move, mergeTarget: { id: "other", rev: 1 } })).code, "conflict");
  assert.equal((await send({ ...move, mergeTarget: { id: "dinner" } })).code, "invalid");
  assert.equal((await send({ ...move, reqId: "peer", mealId: "dinner", items: [line("2", 2)] })).ok, true);
  const modified = await send({ type: "pull" });
  const originalMarks = marks("lunch");
  assert.equal((await actions.saveMeal(move)).code, "conflict");
  assert.deepEqual(request.mock.calls[0].arguments[0].mergeTarget, dinner);
  assert.deepEqual(await send({ type: "pull" }), modified);
  assert.deepEqual(marks("lunch"), originalMarks);
  assert.equal(sql.prepare("SELECT 1 FROM op_seen WHERE op_id = ?").get(move.reqId), undefined);
  Object.assign(cart, modified);
  assert.equal((await actions.saveMeal({ ...move, mergeTarget: dinner })).code, "conflict");
  assert.equal((await actions.saveMeal({ ...move, mergeTarget: null })).code, "conflict");
  assert.equal((await send({ ...move, slot: 4, mergeTarget: dinner })).code, "conflict");
  const result = await actions.saveMeal(move);
  assert.equal(result.mealId, "dinner");
  const op = request.mock.calls.at(-1).arguments[0];
  assert.deepEqual(op.mergeTarget, { id: "dinner", rev: 2 });
  assert.deepEqual(await send(op), result);
  const merged = await send({ type: "pull" });
  assert.equal(merged.meals.find((m) => m.id === "dinner").rev, 3);
  assert.equal(merged.meals.some((m) => m.id === "lunch"), false);
});

test("迁入空餐可保留原单，写入前目标版本突变时整批回滚", async (t) => {
  const { send, marks, sql, DB } = kitchen(t);
  t.mock.method(console, "error", () => {});
  const before = await send({ type: "pull" });
  const move = { ...save, slot: 3, items: [line("1")], mergeTarget: { id: "dinner", rev: 1 } };
  const batch = DB.batch;
  t.mock.method(DB, "batch", (statements) => {
    sql.exec("UPDATE meal SET rev = rev + 1 WHERE id = 'dinner'");
    return batch(statements);
  }, { times: 1 });
  assert.equal((await send(move)).ok, false);
  assert.equal((await send(move)).code, "conflict");
  assert.equal(sql.prepare("SELECT 1 FROM op_seen WHERE op_id = ?").get(move.reqId), undefined);
  const after = await send({ type: "pull" });
  assert.deepEqual(after.bought, before.bought);
  assert.deepEqual(after.stats, before.stats);
  assert.deepEqual(after.meals.find((m) => m.id === "lunch"), before.meals.find((m) => m.id === "lunch"));
  const items = [line("1"), line("2", 2)];
  assert.equal((await send({ ...save, reqId: "empty", slot: 4, items })).mealId, "lunch");
  assert.equal((await send({ type: "pull" })).meals.find((m) => m.id === "lunch").slot, 4);
  assert.deepEqual(marks("lunch"), ["盐", "肉", "蛋"]);
});
