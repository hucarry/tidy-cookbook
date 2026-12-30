import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { compileFunction } from "node:vm";
import * as jsx from "react/jsx-runtime";
import ts from "typescript";
import * as zustand from "zustand";
import * as ingredients from "../src/data/ingredients.ts";
import * as cartSync from "../src/lib/cart-sync.ts";
import * as mealTime from "../src/lib/meal-time.ts";
import * as protocol from "../src/lib/protocol.ts";
import * as consistency from "../worker/order-consistency.ts";

// 运行真实的 TS 处理函数，只注入浏览器 / Worker 环境和测试数据。
function load(file, imports, globals = {}) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  compileFunction(outputText, ["exports", "require", ...Object.keys(globals)])(
    exports, (id) => imports[id], ...Object.values(globals),
  );
  return exports;
}

function cartStore(me) {
  return load("../src/lib/store.ts", {
    zustand, "zustand/middleware": { persist: (init) => init },
    "./auth-store": { useAuth: { getState: () => ({ me }) }, canDelete: (user) => user.role === "owner" },
    "./meal-time": mealTime, "./cart-sync": cartSync, "./protocol": protocol,
    "@/data/dishes": { normalizeDishId: String },
  });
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

function syncClient(store) {
  const sockets = [];
  class Socket {
    static OPEN = 1;
    readyState = 0;
    sent = [];
    constructor() { sockets.push(this); }
    open() { this.readyState = 1; this.onopen(); }
    send(raw) {
      const msg = JSON.parse(raw);
      this.sent.push(msg.reqId ?? msg.opId ?? msg.type);
    }
    receive(msg) { this.onmessage({ data: JSON.stringify(msg) }); }
    close() { this.readyState = 3; this.onclose(); }
  }
  const globals = {
    window: {}, document: { addEventListener() {} }, location: {}, WebSocket: Socket,
    setInterval() {}, setTimeout() {},
  };
  const sync = load("../src/lib/sync.ts", {
    "./auth-store": { getToken: () => null }, "./protocol": protocol, "./store": store,
  }, globals);
  load("../src/lib/meal-actions.ts", { "./sync": sync, "./store": store }, globals);
  sync.connect();
  return { sync, sockets };
}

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
  ws.receive({ type: "snapshot", seq: 7, items: [line("1", 2)] });
  assert.deepEqual(state().inflight, [a, b]);
  ws.receive({ type: "snapshot", seq: 8, items: [line("1", 3), line("2")] });
  ws.receive({ type: "reject", opId: a.opId, code: "invalid", reason: "拒绝" });
  ws.receive({ type: "reject", opId: a.opId, code: "invalid", reason: "重复" });
  assert.equal(denied.mock.callCount(), 1);
  assert.deepEqual(state().inflight, [b]);
  assert.equal(state().qtyOf("1"), 3);
  ws.receive({ type: "ack", opId: b.opId, ok: true, seq: 8 });
  assert.deepEqual(state().inflight, []);
  assert.equal(state().qtyOf("2"), 1);
  sync.disconnect();
});

test("勾选差量保留本地队列，忽略过期消息，缺失序号时只拉一次并等快照后确认", async () => {
  const store = cartStore({ role: "guest" });
  const state = store.useCart.getState;
  const job = { type: "buy", reqId: "buy", mealIds: ["m"], name: "盐", done: true };
  const salt = { mealId: "m", name: "盐" };
  const egg = { mealId: "m", name: "蛋" };
  state().queueBuy(job);
  const { sync, sockets: [ws] } = syncClient(store);
  ws.open();
  ws.receive({ type: "snapshot", seq: 3, items: [line("1")], bought: [] });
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
  assert.deepEqual(state().buyQueue, [job]);
  ws.receive({ type: "snapshot", seq: 6, bought: [salt] });
  await Promise.resolve();
  assert.deepEqual(state().buyQueue, []);
  assert.deepEqual(state().bought, [salt]);
  sync.disconnect();
});

test("订单卡片离线禁删，确认框打开后掉线也不执行删除", (t) => {
  let status = "offline";
  let confirm;
  const { MealCardActions } = load("../src/components/meal-card-actions.tsx", {
    "react/jsx-runtime": jsx,
    "@phosphor-icons/react": { PencilSimple: "i", Trash: "i" },
    "@/lib/sync": { getSyncStatus: () => status, useSyncStatus: () => status },
    "@/lib/confirm-store": { useConfirm: () => (opts) => { confirm = opts.onConfirm; } },
    sonner: { toast() {} },
  });
  const onDelete = t.mock.fn(async () => true);
  const remove = () => MealCardActions({ title: "午餐", onDelete }).props.children[1].props;
  assert.equal(remove().disabled, true);
  status = "online";
  assert.equal(remove().disabled, false);
  remove().onClick();
  status = "offline";
  confirm();
  assert.equal(onDelete.mock.callCount(), 0);
});

const auth = { normalizeName: (name) => name ?? null };
const { KitchenDO } = load("../worker/kitchen-do.ts", {
  "./auth": auth,
  "./meals": load("../worker/meals.ts", { "./auth": auth }),
  "./order-consistency": consistency,
  "../src/data/ingredients": ingredients,
  "../src/data/raw": { RAW: [
    [1, "甲", null, null, null, null, "主|肉 200g;盐 少许"],
    [2, "乙", null, null, null, null, "主|蛋 2个;盐 少许"],
  ] },
  "../src/lib/meal-time": mealTime,
  "../src/lib/protocol": protocol,
}, { WebSocketRequestResponsePair: class {} });

const date = "2026-12-30";
const line = (dishId, qty = 1) => ({ dishId, qty });
const order = { type: "placeOrder", reqId: "order", date, slot: 2, items: [line("1")] };
const save = { type: "saveMeal", reqId: "save", mealId: "lunch", rev: 1, date, slot: 2 };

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

// 在内存 SQLite 上执行实际的读写 SQL，不连接 D1。
function kitchen(t) {
  t.mock.method(Date, "now", () => Date.parse(date + "T10:00:00+08:00"));
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  sql.exec(`
    INSERT INTO cart_item VALUES ('main','1',1,'u',1,1);
    INSERT INTO meal VALUES ('breakfast','main','u',1,'${date}',1,1,1),
                            ('lunch','main','u',1,'${date}',2,1,1),
                            ('dinner','main','u',1,'${date}',3,1,1);
    INSERT INTO meal_item VALUES ('breakfast','1',1,'u'), ('lunch','1',1,'u'),
                                 ('lunch','2',2,'u'), ('dinner','2',1,'u');
    INSERT INTO shopping_done VALUES ('main','lunch','肉',1), ('main','lunch','蛋',1),
                                     ('main','lunch','盐',1), ('main','dinner','蛋',1),
                                     ('main','dinner','盐',1);
  `);
  const DB = {
    prepare(query) {
      const stmt = sql.prepare(query);
      return { bind: (...args) => ({
        first: () => stmt.get(...args),
        all: () => ({ results: stmt.all(...args) }),
        run: () => stmt.run(...args),
      }) };
    },
    batch: (statements) => statements.map((s) => s.all()),
  };
  const messages = [];
  const ws = { send: (raw) => messages.push(JSON.parse(raw)) };
  const peer = { send: t.mock.fn() };
  const storage = new Map();
  const state = {
    storage: { kv: { get: (k) => storage.get(k), put: (k, v) => storage.set(k, v), delete: (k) => storage.delete(k) } },
    setWebSocketAutoResponse() {}, getWebSockets: () => [ws, peer],
  };
  let room = new KitchenDO(state, { DB });
  function restart() { room = new KitchenDO(state, { DB }); }
  async function send(op, role = "guest", v = protocol.PROTOCOL_VERSION) {
    messages.length = 0;
    ws.deserializeAttachment = () => ({ role, userId: "u", v });
    await room.webSocketMessage(ws, JSON.stringify(op));
    return messages.at(-1);
  }
  const marks = (id) => sql.prepare("SELECT name FROM shopping_done WHERE meal_id = ? ORDER BY name")
    .all(id).map((r) => r.name);
  return { send, room, messages, marks, peer, restart, DB };
}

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

test("勾选只写一批并广播实际订单差量，同号重发不反转后续取消", async (t) => {
  const { send, room, messages, marks, peer, DB } = kitchen(t);
  const before = await send({ type: "pull" });
  const reload = t.mock.method(room, "reload");
  const batch = t.mock.method(DB, "batch");
  const buy = { type: "buy", reqId: "mark", mealIds: ["breakfast", "dinner", "breakfast"], name: "肉", done: true };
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
  const buy = { type: "buy", reqId: "same", mealIds: ["lunch", "dinner"], name: "盐", done: true };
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
  const buy = { type: "buy", reqId: "mark", mealIds: ["breakfast"], name: "肉", done: true };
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

test("改份数只清理增量和不再需要的食材，减量仍保留勾选", async (t) => {
  const { send, marks } = kitchen(t);
  assert.equal((await send({ ...save, items: [line("1", 2), line("2")] })).ok, true);
  assert.deepEqual(marks("lunch"), ["蛋"]);
  assert.equal((await send({ ...save, reqId: "edit", rev: 2, items: [line("1", 2)] })).ok, true);
  assert.deepEqual(marks("lunch"), []);
});

test("迁单合并清掉双方共享的旧勾选，保留各自独有且未加量的勾选", async (t) => {
  const { send, marks } = kitchen(t);
  assert.equal((await send({ ...save, slot: 3, items: [line("1")] })).mealId, "dinner");
  assert.deepEqual(marks("lunch"), []);
  assert.deepEqual(marks("dinner"), ["肉", "蛋"]);
});
