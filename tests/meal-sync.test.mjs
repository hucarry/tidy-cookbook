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

test("访客不能乐观批删或重放旧版批删，单道移除仍可离线排队", () => {
  const me = { role: "guest" };
  const { useCart } = load("../src/lib/store.ts", {
    zustand, "zustand/middleware": { persist: (init) => init },
    "./auth-store": { useAuth: { getState: () => ({ me }) }, canDelete: (user) => user.role === "owner" },
    "./meal-time": mealTime, "./cart-sync": cartSync, "@/data/dishes": { normalizeDishId: String },
  });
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
  const sockets = [];
  class Socket {
    static OPEN = 1;
    readyState = 0;
    sent = [];
    constructor() { sockets.push(this); }
    open() { this.readyState = 1; this.onopen(); }
    send(raw) {
      const msg = JSON.parse(raw);
      this.sent.push(msg.reqId ?? msg.type);
    }
    receive(msg) { this.onmessage({ data: JSON.stringify(msg) }); }
    close() { this.readyState = 3; this.onclose(); }
  }
  const cart = {
    buyQueue: [{ type: "buy", reqId: "a", mealIds: ["m"], name: "盐", done: true }],
    requeueInflight() {},
    takeOutbox: () => [],
    applySnapshot: t.mock.fn(),
    onDenied: t.mock.fn(),
    settleBuy: t.mock.fn(),
  };
  const globals = {
    window: {}, document: { addEventListener() {} }, location: {}, WebSocket: Socket,
    setInterval() {}, setTimeout() {},
  };
  const store = { useCart: { getState: () => cart }, setOpSink() {} };
  const sync = load("../src/lib/sync.ts", {
    "./auth-store": { getToken: () => null }, "./protocol": protocol, "./store": store,
  }, globals);
  load("../src/lib/meal-actions.ts", { "./sync": sync, "./store": store }, globals);
  sync.connect();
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
  old.receive({ type: "snapshot" });
  old.receive({ type: "denied" });
  old.receive({ type: "ack", reqId: "a", ok: true });
  await Promise.resolve();
  assert.equal(cart.onDenied.mock.callCount(), 0);
  assert.equal(cart.applySnapshot.mock.callCount(), 0);
  assert.equal(cart.settleBuy.mock.callCount(), 0);
  current.receive({ type: "snapshot" });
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
  const state = { setWebSocketAutoResponse() {}, getWebSockets: () => [ws, peer] };
  const room = new KitchenDO(state, { DB });
  async function send(op, role = "guest") {
    messages.length = 0;
    ws.deserializeAttachment = () => ({ role, userId: "u", v: protocol.PROTOCOL_VERSION });
    await room.webSocketMessage(ws, JSON.stringify(op));
    return messages.at(-1);
  }
  const marks = (id) => sql.prepare("SELECT name FROM shopping_done WHERE meal_id = ? ORDER BY name")
    .all(id).map((r) => r.name);
  return { send, room, messages, marks, peer };
}

test("访客不能批删、清空、补录或修改已过饭点的餐，也不能把午餐并入早餐", async (t) => {
  const { send } = kitchen(t);
  const remove = { type: "removeMany", dishIds: ["1"] };
  assert.equal((await send(remove)).type, "denied");
  assert.equal((await send({ type: "clear" })).type, "denied");
  assert.equal((await send(remove, "owner")).items.length, 0);
  const del = { type: "deleteMeal", mealId: "breakfast", reqId: "delete" };
  for (const op of [del, { ...order, slot: 1 }, { ...save, mealId: "breakfast", items: [] },
    { ...save, mealId: "breakfast", items: [line("1")] }, { ...save, slot: 1, items: [line("1")] }]) {
    assert.equal((await send(op)).code, "forbidden");
  }
  assert.equal((await send(del, "owner")).ok, true);
});

test("合单后刷新失败不给成功回执，同号重试先恢复快照，份数只加一次", async (t) => {
  const { send, room, messages, marks, peer } = kitchen(t);
  await send({ type: "pull" });
  t.mock.method(console, "error", () => {});
  t.mock.method(room, "reload", async () => { throw Error("offline"); }, { times: 1 });
  const result = await send(order);
  assert.equal(result.ok, false);
  assert.equal(result.code, undefined);
  assert.match(result.reason, /已写入/);
  assert.deepEqual(marks("lunch"), ["蛋"]);
  assert.equal(peer.send.mock.callCount(), 0);
  assert.equal((await send(order)).ok, true);
  assert.equal(peer.send.mock.callCount(), 1);
  assert.deepEqual(messages.map((m) => m.type), ["snapshot", "ack"]);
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
