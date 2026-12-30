import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { compileFunction } from "node:vm";
import ts from "typescript";
import * as zustand from "zustand";
import * as ingredients from "../src/data/ingredients.ts";
import * as cartSync from "../src/lib/cart-sync.ts";
import * as mealTime from "../src/lib/meal-time.ts";
import * as protocol from "../src/lib/protocol.ts";
import * as consistency from "../worker/order-consistency.ts";

const RAW = [
  [1, "甲", null, null, null, null, "主|肉 200g;盐 少许"],
  [2, "乙", null, null, null, null, "主|蛋 2个;盐 少许"],
  [3, "丙", null, null, null, null, "主|肉 100g;盐 半小勺"],
  [4, "丁", null, null, null, null, "主|肉 200g;盐 1小勺"],
];
const dishById = new Map(RAW.map((r) => [String(r[0]), { ingredients: ingredients.parseIngredients(r[6]) }]));

// 运行真实的 TS 处理函数，只注入浏览器 / Worker 环境和测试数据。
export function load(file, imports, globals = {}) {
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

export function cartStore(me, persist = (init) => init) {
  return load("../src/lib/store.ts", {
    zustand, "zustand/middleware": { persist },
    "./auth-store": { useAuth: { getState: () => ({ me }) }, canDelete: (user) => user.role === "owner" },
    "./meal-time": mealTime, "./cart-sync": cartSync, "./protocol": protocol,
    "@/data/dishes": { normalizeDishId: String, dishById },
  });
}

export function syncClient(store) {
  const sockets = [];
  class Socket {
    static OPEN = 1;
    readyState = 0;
    sent = [];
    ops = [];
    constructor(url) { this.url = url; sockets.push(this); }
    open() { this.readyState = 1; this.onopen(); }
    send(raw) {
      const msg = JSON.parse(raw);
      this.ops.push(msg);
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
  const actions = load("../src/lib/meal-actions.ts", {
    "./sync": sync, "./store": store, "./protocol": protocol, sonner: { toast() {} },
  }, globals);
  sync.connect();
  return { sync, sockets, actions };
}

const auth = { normalizeName: (name) => name ?? null };
const { KitchenDO } = load("../worker/kitchen-do.ts", {
  "./auth": auth,
  "./meals": load("../worker/meals.ts", { "./auth": auth }),
  "./order-consistency": consistency,
  "../src/data/ingredients": ingredients,
  "../src/data/raw": { RAW },
  "../src/lib/meal-time": mealTime,
  "../src/lib/protocol": protocol,
}, { WebSocketRequestResponsePair: class {} });

export const date = "2026-12-30";
export const line = (dishId, qty = 1) => ({ dishId, qty });

// 在内存 SQLite 上执行实际的读写 SQL，不连接 D1。
export function kitchen(t) {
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
    batch(statements) {
      // 模拟 D1 的批次原子性，包括某一条语句失败时的整批回滚。
      sql.exec("BEGIN");
      try {
        const results = statements.map((s) => s.all());
        sql.exec("COMMIT");
        return results;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const messages = [];
  const ws = { send: (raw) => messages.push(JSON.parse(raw)) };
  const peer = {
    send: t.mock.fn(),
    deserializeAttachment: () => ({ userId: "peer", role: "guest", v: protocol.PROTOCOL_VERSION }),
  };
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
  return { send, room, messages, marks, peer, restart, DB, sql, ws };
}
