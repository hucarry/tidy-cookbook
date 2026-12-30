/**
 * 一个厨房 = 一个 Durable Object 实例。
 *
 * 免费版有两个坑，这里都绕开了：
 *  1. 每条 WebSocket 消息都算一次 DO 请求（100k/天）。所以只在真正变更时广播，
 *     心跳交给 setWebSocketAutoResponse —— 平台层直接回 pong，不唤醒 DO、不计请求。
 *  2. duration 按 GB-s 计费。用 Hibernation API（acceptWebSocket 而非 accept），
 *     空闲时对象休眠，不产生 duration 费用。
 *
 * 数据分三层：
 *  - 点菜单（cart_item）：随时可改，delta / set / removeMany / clear 走离线队列，按 opId 去重和回执。
 *  - 周菜谱（plan_slot + plan_item）：在线保存，确认时原子地从草稿转成订单，不扣点菜单。
 *  - 订单（meal + meal_item）：一个「就餐日期 + 餐别」一张。placeOrder / saveMeal / deleteMeal / buy
 *    必须在线、带 reqId、回 ack；reqId 记进 op_seen，重发不会重复执行。
 *
 * 所有消息串行处理（enqueue）：D1 调用会让出执行权，不串行的话两条消息会交错读写。
 */

import { parseIngredients } from "../src/data/ingredients";
import { RAW } from "../src/data/raw";
import { normalizeName } from "./auth";
import { assembleMeals, ITEM_COLS, MEAL_COLS, type ItemRow, type MealRow as DbMealRow } from "./meals";
import {
  addDays,
  isMealDate,
  isMealOver,
  isSlot,
  mealDayOf,
  mealTitle,
  weekdayOf,
} from "../src/lib/meal-time";
import {
  applyBoughtChange,
  coversDemand,
  createDemandLookup,
  matchesBuyDemand,
  PROTOCOL_VERSION,
  type BoughtChange,
  type BoughtMark,
  type CartItem,
  type PlanItem,
  type PlanSlot,
  type RequestError,
  type RequestOp,
  type ServerMessage,
  type Snapshot,
} from "../src/lib/protocol";
import { hasCartQuantities, placeOrderKey, type CartVersion } from "./order-consistency";

/** dishId → 菜名，只用来拼通知文案和校验 dishId */
const DISH_NAME = new Map<string, string>(RAW.map((r) => [String(r[0]), r[1]]));

/** 与买菜清单使用同一套用量规则。订单快照只读，连续勾选可复用同一份汇总。 */
const DISH_INGREDIENTS = new Map(RAW.map((r) => [String(r[0]), { ingredients: parseIngredients(r[6]) }]));
const demandOf = createDemandLookup(DISH_INGREDIENTS);

type Attachment = {
  userId: string;
  role: "owner" | "guest";
  name?: string;
  kitchen?: string;
  /** 客户端协议版本；缺失按 0（旧页面） */
  v?: number;
};

type Item = { dishId: string; qty: number };

/** 订单类操作的处理结果，原样变成 ack */
type Result = { ok: true; mealId?: string } | { ok: false; code?: RequestError; reason: string };

const OLD_VERSION = "页面已更新，请刷新";
const BUSY = "服务器出错了，请重试";

/** 校验并合并 items：dishId 必须存在，qty 必须是正整数；重复的菜份数相加。非法返回 null */
function normItems(raw: unknown, plan = false): PlanItem[] | null {
  if (!Array.isArray(raw)) return null;
  const m = new Map<string, PlanItem>();
  for (const it of raw) {
    if (!it || typeof it !== "object") return null;
    const { dishId, qty, note, options } = it as Partial<PlanItem>;
    if (typeof dishId !== "string" || !DISH_NAME.has(dishId)) return null;
    if (typeof qty !== "number" || !Number.isSafeInteger(qty) || qty <= 0) return null;
    const prev = m.get(dishId);
    const line: PlanItem = { dishId, qty: (prev?.qty ?? 0) + qty };
    if (!Number.isSafeInteger(line.qty)) return null;
    if (plan) {
      if (note !== undefined && typeof note !== "string") return null;
      if (options !== undefined && typeof options !== "string") return null;
      if (prev && (prev.note !== note || prev.options !== options)) return null;
      line.note = note;
      line.options = options;
    }
    m.set(dishId, line);
  }
  return [...m.values()];
}

/** 以餐饮日所在周的周一为起点，覆盖本周和下周，右端不含。 */
function planWindow(today: string) {
  const start = addDays(today, -((weekdayOf(today) + 6) % 7));
  return { start, end: addDays(start, 14) };
}

type PlanRow = Omit<PlanSlot, "items"> & Item & { note: string | null; options: string | null };

function assemblePlans(rows: PlanRow[]): PlanSlot[] {
  const slots = new Map<string, PlanSlot>();
  for (const { dishId, qty, note, options, ...row } of rows) {
    let plan = slots.get(row.id);
    if (!plan) {
      plan = { ...row, updatedBy: normalizeName(row.updatedBy), items: [] };
      slots.set(row.id, plan);
    }
    const item: PlanItem = { dishId, qty };
    if (note !== null) item.note = note;
    if (options !== null) item.options = options;
    plan.items.push(item);
  }
  return [...slots.values()];
}

type MealRow = {
  id: string;
  mealDate: string;
  slot: number;
  rev: number;
  orderedBy: string;
  orderedAt: number;
};
type StoredItem = { dishId: string; qty: number; addedById: string | null };

export class KitchenDO implements DurableObject {
  private kitchenId = "main";
  private snap: Snapshot | null = null;
  /** 写入已提交但刷新失败时，下一份快照也要补给其他设备。 */
  private broadcastPending = false;
  /** 消息串行队列 */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private state: DurableObjectState,
    private env: { DB: D1Database; BARK_URL?: string },
  ) {
    // 平台层自动应答心跳：客户端发 "ping" 直接回 "pong"，DO 不被唤醒也不计费
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** 排队执行：前一条处理完才轮到下一条，出错不会堵住后面的 */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** 同一厨房串行推进。DO 休眠时连接还在，同日唤醒沿用基线，下一条差量仍连续。 */
  private snapshotSeq(today: string, resume = false): number {
    const kv = this.state.storage.kv;
    const previous = kv.get<{ today: string; seq: number }>("snapshotSeq");
    if (resume && kv.get<boolean>("broadcastPending")) this.broadcastPending = true;
    if (resume && !this.broadcastPending && previous?.today === today) return previous.seq;
    if (previous && previous.today !== today) this.broadcastPending = true;
    const seq = (previous?.seq ?? 0) + 1;
    kv.put("snapshotSeq", { today, seq });
    return seq;
  }

  /** D1 可能已经提交。即使下次消息到来前发生休眠，也须推进序号并补发完整状态。 */
  private invalidateSnapshot() {
    this.snap = null;
    this.broadcastPending = true;
    this.state.storage.kv.put("broadcastPending", true);
  }

  /**
   * 取当前快照。首次用到时从 D1 装载；之后每次都先看「今天」有没有变（跨过凌晨 4 点），
   * 变了就重新装载 —— 昨天的订单要离开 meals / bought。
   */
  private async load(): Promise<Snapshot> {
    const today = mealDayOf(Date.now());
    if (this.snap && this.snap.today === today) return this.snap;
    return this.reload(today, !this.snap && !this.broadcastPending);
  }

  /** 从 D1 整体重读（一次 batch，一个往返） */
  private async reload(today = mealDayOf(Date.now()), resume = false): Promise<Snapshot> {
    const K = this.kitchenId;
    const db = this.env.DB;
    const { start, end } = planWindow(today);
    const [items, meals, mealItems, bought, stats, plans] = await db.batch([
      db
        .prepare(
          `SELECT c.dish_id AS dishId, c.qty, c.added_at AS addedAt,
                  c.added_by AS addedById, u.display_name AS addedBy
             FROM cart_item c LEFT JOIN user u ON u.id = c.added_by
            WHERE c.kitchen_id = ? ORDER BY c.added_at`,
        )
        .bind(K),
      db
        .prepare(
          `SELECT ${MEAL_COLS}
             FROM meal m LEFT JOIN user u ON u.id = m.ordered_by
            WHERE m.kitchen_id = ? AND m.meal_date >= ?
            ORDER BY m.meal_date, m.slot, m.ordered_at, m.id`,
        )
        .bind(K, today),
      db
        .prepare(
          `SELECT ${ITEM_COLS}
             FROM meal_item i
             JOIN meal m ON m.id = i.meal_id
             LEFT JOIN user u ON u.id = i.added_by
            WHERE m.kitchen_id = ? AND m.meal_date >= ?
            ORDER BY i.rowid`,
        )
        .bind(K, today),
      db
        .prepare(
          `SELECT s.meal_id AS mealId, s.name
             FROM shopping_done s JOIN meal m ON m.id = s.meal_id
            WHERE m.kitchen_id = ? AND m.meal_date >= ?
            ORDER BY s.updated_at`,
        )
        .bind(K, today),
      db.prepare(`SELECT dish_id AS dishId, order_count AS count FROM dish_stat WHERE kitchen_id = ?`).bind(K),
      db.prepare(
        `SELECT p.id, p.date, p.meal_type AS slot, p.rev, p.updated_at AS updatedAt,
                p.updated_by AS updatedById, u.display_name AS updatedBy,
                i.dish_id AS dishId, i.qty, i.note, i.options
           FROM plan_slot p JOIN plan_item i ON i.slot_id = p.id
           LEFT JOIN user u ON u.id = p.updated_by
          WHERE p.kitchen_id = ? AND p.date >= ? AND p.date < ?
          ORDER BY p.date, p.meal_type, i.id`,
      ).bind(K, start, end),
    ]);

    const mealList = assembleMeals(
      (meals.results ?? []) as DbMealRow[],
      (mealItems.results ?? []) as ItemRow[],
    );
    const statMap: Record<string, number> = {};
    for (const r of (stats.results ?? []) as { dishId: string; count: number }[]) statMap[r.dishId] = r.count;

    this.snap = {
      seq: this.snapshotSeq(today, resume),
      today,
      items: (items.results ?? []) as CartItem[],
      meals: mealList,
      planSlots: assemblePlans((plans.results ?? []) as PlanRow[]),
      bought: (bought.results ?? []) as BoughtMark[],
      stats: statMap,
    };
    return this.snap;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    this.kitchenId = url.searchParams.get("kitchen") ?? "main";

    // 定时任务入口（只有 Worker 内部能调到，外部请求进不来这里）
    if (url.pathname === "/rollover") {
      return this.enqueue(async () => {
        const now = Date.now();
        // 只清过期的幂等记录；点菜单不碰。今天变了，重读订单并广播
        const r = await this.env.DB.prepare(`DELETE FROM op_seen WHERE kitchen_id = ? AND at < ?`)
          .bind(this.kitchenId, now - 3 * 86400_000)
          .run();
        await this.reload(mealDayOf(now));
        this.broadcast();
        return Response.json({ ok: true, today: this.snap?.today, purged: r.meta?.changes ?? 0 });
      });
    }

    if (req.headers.get("Upgrade") !== "websocket")
      return new Response("expected websocket", { status: 426 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    const attachment: Attachment = {
      userId: url.searchParams.get("uid") ?? "?",
      role: (url.searchParams.get("role") as Attachment["role"]) ?? "guest",
      name: url.searchParams.get("name") ?? undefined,
      kitchen: this.kitchenId,
      v: Number(url.searchParams.get("v")) || 0,
    };
    // 附着在 socket 上，休眠唤醒后仍可读回，不用重查数据库
    server.serializeAttachment(attachment);
    this.state.acceptWebSocket(server);

    // 旧连接在读写和广播前都要先升级。
    if ((attachment.v ?? 0) < PROTOCOL_VERSION) this.tooOld(server, attachment);
    else await this.enqueue(async () => this.sendSnapshot(server, await this.load()));

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string") return;
    let op: Record<string, unknown>;
    try {
      op = JSON.parse(raw);
    } catch {
      return;
    }
    if (!op || typeof op !== "object" || typeof op.type !== "string") return;

    await this.enqueue(async () => {
      try {
        await this.handle(ws, op);
      } catch {
        // 包括首次唤醒读取失败。无法确定是否写入，下一次 pull 重读权威状态。
        console.error("sync failed", op.type);
        this.invalidateSnapshot();
        if (typeof op.opId === "string") this.send(ws, { type: "reject", opId: op.opId, reason: BUSY });
        else if (typeof op.reqId === "string") this.send(ws, { type: "ack", reqId: op.reqId, ok: false, reason: BUSY });
        else ws.close(1011, BUSY);
      }
    });
  }

  private send(ws: WebSocket, msg: ServerMessage) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* 连接已断，忽略 */
    }
  }

  private sendSnapshot(ws: WebSocket, snap: Snapshot, cartOpId?: string) {
    if (this.broadcastPending) this.broadcast(undefined, cartOpId ? { ws, cartOpId } : undefined);
    else this.send(ws, { type: "snapshot", ...snap, cartOpId });
  }

  private async handle(ws: WebSocket, op: Record<string, unknown>) {
    const who = (ws.deserializeAttachment() ?? {}) as Attachment;
    // 休眠唤醒后 fetch 没跑过，kitchenId 从 socket 上读回
    if (who.kitchen) this.kitchenId = who.kitchen;
    const type = op.type as string;

    if ((who.v ?? 0) < PROTOCOL_VERSION || type === "lock" || type === "unlock") {
      // 旧版收到 denied 后会主动 pull，避免反复拒绝同一连接。
      if (type !== "pull" || (who.v ?? 0) >= 2) this.tooOld(ws, who);
      return;
    }
    if (type === "pull") {
      this.sendSnapshot(ws, await this.load());
      return;
    }

    const isRequest = type === "placeOrder" || type === "saveMeal" || type === "deleteMeal" || type === "buy"
      || type === "savePlan" || type === "confirmPlan";
    const isCart = type === "delta" || type === "set" || type === "removeMany" || type === "clear";
    if (!isRequest && !isCart) {
      if (typeof op.opId === "string") this.send(ws, { type: "reject", opId: op.opId, code: "invalid", reason: "未知操作" });
      return;
    }
    const id = isCart ? op.opId : op.reqId;
    if (typeof id !== "string" || !id) {
      this.send(ws, { type: "denied", reason: "缺少操作编号" });
      return;
    }

    const snap = await this.load();
    if (isCart) {
      await this.handleCart(ws, id, op, who, snap);
      return;
    }

    await this.handleRequest(ws, op as unknown as RequestOp, who, snap);
  }

  /**
   * 客户端协议过旧。v2 起的页面认识 reload，会自动刷新一次拿新代码；
   * 更早的页面不认识，只能提示用户手动刷新
   */
  private tooOld(ws: WebSocket, who: Attachment) {
    if ((who.v ?? 0) >= 2) this.send(ws, { type: "reload" });
    else this.send(ws, { type: "denied", reason: OLD_VERSION });
  }

  private seen(id: string) {
    return this.env.DB.prepare(`SELECT meal_id AS mealId FROM op_seen WHERE op_id = ? AND kitchen_id = ?`)
      .bind(id, this.kitchenId)
      .first<{ mealId: string | null }>();
  }

  /** 回执只发给当前连接。重发时不能再次覆盖其他设备之后做的修改。 */
  private async handleCart(ws: WebSocket, opId: string, op: Record<string, unknown>, who: Attachment, snap: Snapshot) {
    const reject = (reason: string, code: "invalid" | "forbidden" = "invalid") =>
      this.send(ws, { type: "reject", opId, code, reason });
    const ack = () => this.send(ws, { type: "ack", opId, seq: snap.seq, ok: true });
    if (op.type !== "delta" && op.type !== "set" && who.role !== "owner") {
      return reject("只有主人能批量删除或清空点菜单", "forbidden");
    }

    const db = this.env.DB;
    const K = this.kitchenId;
    const key = `cart:${K}:${who.userId}:${opId}`;
    if (await this.seen(key)) {
      this.sendSnapshot(ws, snap, op.type === "delta" ? opId : undefined);
      return ack();
    }

    const now = Date.now();
    let write: D1PreparedStatement;
    let items: CartItem[];
    switch (op.type) {
      case "delta":
      case "set": {
        const { dishId } = op;
        if (typeof dishId !== "string" || !dishId) return reject("菜品或份数有误");
        const found = snap.items.find((i) => i.dishId === dishId);
        let qty = op.qty;
        if (op.type === "delta") {
          if (!DISH_NAME.has(dishId) || typeof op.delta !== "number" || !Number.isSafeInteger(op.delta) || !op.delta)
            return reject("菜品或增减份数有误");
          // 同一厨房串行处理，每次都基于前一笔已提交的份数计算，减到零后不产生负数。
          qty = Math.max(0, (found?.qty ?? 0) + op.delta);
        }
        if (typeof qty !== "number" || !Number.isSafeInteger(qty) || qty < 0) return reject("菜品或份数有误");
        if (qty === 0) {
          write = db.prepare(`DELETE FROM cart_item WHERE kitchen_id = ? AND dish_id = ?`).bind(K, dishId);
          items = snap.items.filter((i) => i.dishId !== dishId);
        } else {
          if (!DISH_NAME.has(dishId)) return reject("菜品不存在");
          const addedAt = found?.addedAt ?? now;
          write = db.prepare(
            `INSERT INTO cart_item (kitchen_id, dish_id, qty, added_by, added_at, updated_at)
             VALUES (?,?,?,?,?,?)
             ON CONFLICT(kitchen_id, dish_id) DO UPDATE SET qty = excluded.qty, updated_at = excluded.updated_at`,
          ).bind(K, dishId, qty, who.userId, addedAt, now);
          items = found
            ? snap.items.map((i) => i === found ? { ...i, qty } : i)
            : [...snap.items, {
                dishId, qty, addedAt, addedById: who.userId,
                addedBy: who.name ?? (await this.nameOf(who.userId)),
              }];
        }
        break;
      }
      case "removeMany": {
        const ids = op.dishIds;
        if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== "string" || !id))
          return reject("请选择要删除的菜品");
        const kill = new Set(ids);
        write = db.prepare(
          `DELETE FROM cart_item WHERE kitchen_id = ? AND dish_id IN (SELECT value FROM json_each(?))`,
        ).bind(K, JSON.stringify([...kill]));
        items = snap.items.filter((i) => !kill.has(i.dishId));
        break;
      }
      case "clear":
        write = db.prepare(`DELETE FROM cart_item WHERE kitchen_id = ?`).bind(K);
        items = [];
        break;
      default:
        return reject("未知操作");
    }

    // 数据和幂等记录同批提交，成功后才更新内存并广播。
    await db.batch([write, this.opSeen(key, null, now)]);
    snap.items = items;
    snap.seq = this.snapshotSeq(snap.today);
    this.broadcast(undefined, op.type === "delta" ? { ws, cartOpId: opId } : undefined);
    ack();
  }

  // ───────────────────────── 订单类操作 ─────────────────────────

  /** 去重 → 执行 → 广播新状态 → 回 ack */
  private async handleRequest(ws: WebSocket, op: RequestOp, who: Attachment, snap: Snapshot) {
    const reqId = op.reqId;
    const withSeq = op.type === "buy" || op.type === "savePlan" || op.type === "confirmPlan";
    const ack = (r: Result) => this.send(ws, {
      type: "ack", reqId, ...r, ...(withSeq && r.ok ? { seq: this.snap?.seq } : {}),
    });

    const seen = await this.seen(reqId);
    if (seen) {
      // 重试旧勾选不能重放旧差量。回执携带当前序号，客户端缺状态时会 pull。
      if (op.type !== "buy" || this.broadcastPending) this.sendSnapshot(ws, snap);
      ack({ ok: true, ...(seen.mealId ? { mealId: seen.mealId } : {}) });
      return;
    }

    let r: Result;
    switch (op.type) {
      case "placeOrder":
        r = await this.placeOrder(op, who, snap);
        break;
      case "saveMeal":
        r = await this.saveMeal(op, who, snap);
        break;
      case "deleteMeal":
        r = await this.deleteMeal(op, who, snap);
        break;
      case "savePlan":
        r = await this.savePlan(op, who, snap);
        break;
      case "confirmPlan":
        r = await this.confirmPlan(op, who, snap);
        break;
      case "buy":
        return ack(await this.buy(op, snap));
    }

    if (r.ok) {
      try {
        await this.reload();
        this.broadcast();
      } catch {
        // op_seen 已与写入一起提交。不带 code 表示可用原 reqId 重试，买菜队列不能撤销。
        console.error("reload failed");
        this.invalidateSnapshot();
        ack({ ok: false, reason: "已写入，暂未同步，请重试刷新" });
        return;
      }
    } else if (this.broadcastPending) {
      // 例如切日后的首条消息确认了已过期的宵夜。跳过操作也要先同步新餐饮日。
      this.broadcast();
    }
    ack(r);
  }

  private opSeen(reqId: string, mealId: string | null, now: number) {
    return this.env.DB.prepare(`INSERT INTO op_seen (op_id, kitchen_id, meal_id, at) VALUES (?,?,?,?)`).bind(
      reqId,
      this.kitchenId,
      mealId,
      now,
    );
  }

  /** 用一个绑定参数传食材集合，避免大订单超出 SQL 参数数量上限。和订单一起提交。 */
  private filterBought(mealId: string, mode: "keep" | "remove", names: Set<string>) {
    const predicate = mode === "keep" ? "NOT IN" : "IN";
    return this.env.DB.prepare(
      `DELETE FROM shopping_done WHERE meal_id = ? AND name ${predicate} (SELECT value FROM json_each(?))`,
    ).bind(mealId, JSON.stringify([...names]));
  }

  /** dish_stat 增减（delta 可负，不低于 0） */
  private statStmt(dishId: string, delta: number) {
    return this.env.DB.prepare(
      `INSERT INTO dish_stat (kitchen_id, dish_id, order_count) VALUES (?,?,MAX(0,?))
       ON CONFLICT(kitchen_id, dish_id) DO UPDATE SET order_count = MAX(0, order_count + ?)`,
    ).bind(this.kitchenId, dishId, delta, delta);
  }

  private async readMeal(id: string): Promise<{ row: MealRow; items: StoredItem[] } | null> {
    const K = this.kitchenId;
    const row = await this.env.DB.prepare(
      `SELECT id, meal_date AS mealDate, slot, rev, ordered_by AS orderedBy, ordered_at AS orderedAt
         FROM meal WHERE id = ? AND kitchen_id = ?`,
    )
      .bind(id, K)
      .first<MealRow>();
    if (!row) return null;
    const items = await this.env.DB.prepare(
      `SELECT dish_id AS dishId, qty, added_by AS addedById FROM meal_item WHERE meal_id = ? ORDER BY rowid`,
    )
      .bind(id)
      .all<StoredItem>();
    return { row, items: items.results ?? [] };
  }

  /** (date, slot) 已有的订单（排除 excludeId）。旧数据同一餐可能有多条，取最早的 */
  private async findSlot(date: string, slot: number, excludeId = ""): Promise<string | null> {
    const r = await this.env.DB.prepare(
      `SELECT id FROM meal WHERE kitchen_id = ? AND meal_date = ? AND slot = ? AND id != ?
        ORDER BY ordered_at, id LIMIT 1`,
    )
      .bind(this.kitchenId, date, slot, excludeId)
      .first<{ id: string }>();
    return r?.id ?? null;
  }

  /** 迁单的第一条写入。和 planSeen 一样，在同一批次内锁定原单版本及目标餐（含空餐）。 */
  private moveSeen(op: Extract<RequestOp, { type: "saveMeal" }>, mealId: string, now: number) {
    return this.env.DB.prepare(
      `INSERT INTO op_seen (op_id, kitchen_id, meal_id, at)
       VALUES (?, (SELECT s.kitchen_id FROM meal s
                    WHERE s.kitchen_id = ? AND s.id = ? AND s.rev = ?
                      AND (SELECT m.id, m.rev FROM meal m
                            WHERE m.kitchen_id = s.kitchen_id AND m.meal_date = ? AND m.slot = ? AND m.id != s.id
                            ORDER BY m.ordered_at, m.id LIMIT 1) IS (?, ?)), ?, ?)`,
    ).bind(op.reqId, this.kitchenId, op.mealId, op.rev, op.date, op.slot,
      op.mergeTarget?.id ?? null, op.mergeTarget?.rev ?? null, mealId, now);
  }

  /**
   * 串行队列已按快照检查版本。写入时再向 D1 核对一次，防止快照之外的变动：
   * 版本不符时子查询返回 NULL，op_seen.kitchen_id 的 NOT NULL 约束令整批回滚。
   * 确认时还要保证最早单仍是指定版本，未指定目标则必须仍然无单。
   */
  private planSeen(
    reqId: string,
    plan: PlanSlot,
    now: number,
    confirm?: { mealId: string; target?: { id: string; rev: number } },
  ) {
    // 行值用 IS 比较，无单时子查询与预期值同为 (NULL, NULL)。
    const checkMeal = confirm ? `
      AND (SELECT m.id, m.rev FROM meal m
            WHERE m.kitchen_id = p.kitchen_id AND m.meal_date = p.date AND m.slot = p.meal_type
            ORDER BY m.ordered_at, m.id LIMIT 1) IS (?, ?)` : "";
    const args = confirm ? [confirm.target?.id ?? null, confirm.target?.rev ?? null] : [];
    return this.env.DB.prepare(
      `INSERT INTO op_seen (op_id, kitchen_id, meal_id, at)
       VALUES (?, (SELECT p.kitchen_id FROM plan_slot p
                    WHERE p.kitchen_id = ? AND p.id = ? AND p.rev = ? ${checkMeal}), ?, ?)`,
    ).bind(reqId, this.kitchenId, plan.id, plan.rev, ...args, confirm?.mealId ?? null, now);
  }

  private async savePlan(
    op: Extract<RequestOp, { type: "savePlan" }>,
    who: Attachment,
    snap: Snapshot,
  ): Promise<Result> {
    if (!isMealDate(op.date) || !isSlot(op.slot) || !Number.isSafeInteger(op.rev) || op.rev < 0)
      return { ok: false, code: "invalid", reason: "计划日期、餐别或版本有误" };
    const now = Date.now();
    const today = mealDayOf(now);
    if (isMealOver(op.date, op.slot, now, today))
      return { ok: false, code: "expired", reason: "已过饭点，已跳过这餐" };
    if (op.date >= planWindow(today).end)
      return { ok: false, code: "invalid", reason: "只能安排本周和下周的餐" };

    const plan = snap.planSlots.find((p) => p.date === op.date && p.slot === op.slot);
    if (plan?.id !== op.slotId || (plan?.rev ?? 0) !== op.rev)
      return { ok: false, code: "conflict", reason: "这餐的计划已变更，请重新查看" };
    const items = normItems(op.items, true);
    if (!items || (!plan && !items.length)) return { ok: false, code: "invalid", reason: "计划菜品有误" };

    const db = this.env.DB;
    const id = plan?.id ?? crypto.randomUUID();
    const stmts: D1PreparedStatement[] = [];
    if (!plan) {
      stmts.push(
        db.prepare(
          `INSERT INTO plan_slot (id, kitchen_id, date, meal_type, updated_by, updated_at) VALUES (?,?,?,?,?,?)`,
        ).bind(id, this.kitchenId, op.date, op.slot, who.userId, now),
        this.opSeen(op.reqId, null, now),
      );
    } else {
      stmts.push(this.planSeen(op.reqId, plan, now));
      if (items.length) {
        stmts.push(
          db.prepare(`UPDATE plan_slot SET rev = rev + 1, updated_by = ?, updated_at = ? WHERE id = ?`)
            .bind(who.userId, now, id),
          db.prepare(`DELETE FROM plan_item WHERE slot_id = ?`).bind(id),
        );
      } else {
        // ON DELETE CASCADE 一起清掉明细。
        stmts.push(db.prepare(`DELETE FROM plan_slot WHERE id = ?`).bind(id));
      }
    }
    if (items.length) {
      stmts.push(db.prepare(
        `INSERT INTO plan_item (slot_id, dish_id, qty, note, options)
         SELECT ?, json_extract(value, '$.dishId'), json_extract(value, '$.qty'),
                json_extract(value, '$.note'), json_extract(value, '$.options')
           FROM json_each(?) ORDER BY key`,
      ).bind(id, JSON.stringify(items)));
    }
    await db.batch(stmts);
    return { ok: true };
  }

  private async confirmPlan(
    op: Extract<RequestOp, { type: "confirmPlan" }>,
    who: Attachment,
    snap: Snapshot,
  ): Promise<Result> {
    const merge = op.mergeTarget;
    if (typeof op.slotId !== "string" || !op.slotId || !Number.isSafeInteger(op.rev) || op.rev < 1
      || (merge !== undefined && (!merge || typeof merge.id !== "string" || !merge.id
        || !Number.isSafeInteger(merge.rev) || merge.rev < 0)))
      return { ok: false, code: "invalid", reason: "计划或合并目标有误" };

    const plan = snap.planSlots.find((p) => p.id === op.slotId);
    if (!plan) return { ok: false, code: "not_found", reason: "这餐的计划已不存在或已确认" };
    if (plan.rev !== op.rev) return { ok: false, code: "conflict", reason: "计划已变更，请重新确认" };
    const now = Date.now();
    const today = mealDayOf(now);
    if (isMealOver(plan.date, plan.slot, now, today))
      return { ok: false, code: "expired", reason: "已过饭点，已跳过这餐" };

    // 快照按日期、餐别、ordered_at、id 排序，旧数据同餐多单时只选最早的一单。
    const target = snap.meals.find((m) => m.mealDate === plan.date && m.slot === plan.slot);
    if (target && !merge) return { ok: false, code: "occupied", reason: "这餐已有订单，已跳过" };
    if (merge && (merge.id !== target?.id || merge.rev !== target.rev))
      return { ok: false, code: "conflict", reason: "合并目标已变更，请重新确认" };

    // 仅消费持久化的明细，不接受客户端临时更改菜品或份数。
    const items = normItems(plan.items);
    if (!items?.length) return { ok: false, code: "invalid", reason: "计划中的菜品已失效，请重新编辑" };
    const previous = new Map(target?.items.map((i) => [i.dishId, i.qty]));
    if (items.some((it) => !Number.isSafeInteger((previous.get(it.dishId) ?? 0) + it.qty)
      || !Number.isSafeInteger((snap.stats[it.dishId] ?? 0) + it.qty)))
      return { ok: false, code: "invalid", reason: "份数过多" };

    const db = this.env.DB;
    const mealId = target?.id ?? crypto.randomUUID();
    const stmts = [this.planSeen(op.reqId, plan, now, { mealId, target })];
    if (target) {
      stmts.push(
        db.prepare(`UPDATE meal SET rev = rev + 1, updated_at = ? WHERE id = ?`).bind(now, mealId),
        this.filterBought(mealId, "remove", new Set(demandOf(items).keys())),
      );
    } else {
      stmts.push(db.prepare(
        `INSERT INTO meal (id, kitchen_id, ordered_by, ordered_at, meal_date, slot, rev, updated_at)
         VALUES (?,?,?,?,?,?,1,?)`,
      ).bind(mealId, this.kitchenId, who.userId, now, plan.date, plan.slot, now));
    }
    // 直接在 D1 中批量复制，保留原有 added_by；只给新增份数记销量。
    stmts.push(
      db.prepare(
        `INSERT INTO meal_item (meal_id, dish_id, qty, added_by)
         SELECT ?, dish_id, qty, ? FROM plan_item WHERE slot_id = ? ORDER BY id
         ON CONFLICT(meal_id, dish_id) DO UPDATE SET qty = qty + excluded.qty`,
      ).bind(mealId, who.userId, plan.id),
      db.prepare(
        `INSERT INTO dish_stat (kitchen_id, dish_id, order_count)
         SELECT ?, dish_id, qty FROM plan_item WHERE slot_id = ?
         ON CONFLICT(kitchen_id, dish_id) DO UPDATE SET order_count = order_count + excluded.order_count`,
      ).bind(this.kitchenId, plan.id),
      db.prepare(`DELETE FROM plan_slot WHERE id = ?`).bind(plan.id),
    );
    await db.batch(stmts);
    this.notify(who, "点好", plan.date, plan.slot, today, items);
    return { ok: true, mealId };
  }

  private async placeOrder(
    op: Extract<RequestOp, { type: "placeOrder" }>,
    who: Attachment,
    snap: Snapshot,
  ): Promise<Result> {
    const items = normItems(op.items);
    if (!items || !items.length) return { ok: false, code: "invalid", reason: "没有可下单的菜" };
    if (!isSlot(op.slot)) return { ok: false, code: "invalid", reason: "用餐时间不正确" };
    if (!isMealDate(op.date))
      return { ok: false, code: "invalid", reason: "用餐日期不正确" };
    if (who.role !== "owner" && isMealOver(op.date, op.slot, Date.now(), snap.today))
      return { ok: false, code: "forbidden", reason: "已过饭点，只有主人能补录" };

    const K = this.kitchenId;
    const db = this.env.DB;
    const now = Date.now();
    const userId = who.userId;
    const marks = items.map(() => "?").join(",");
    const cartRows = await db
      .prepare(
        `SELECT dish_id AS dishId, qty, updated_at AS updatedAt
           FROM cart_item
          WHERE kitchen_id = ? AND dish_id IN (${marks})`,
      )
      .bind(K, ...items.map((item) => item.dishId))
      .all<CartVersion>();
    const cart = cartRows.results ?? [];
    if (!hasCartQuantities(cart, items))
      return { ok: false, code: "conflict", reason: "点菜单已变更，已刷新" };

    // reqId 之外再记录一次基于点菜单版本的幂等键，防止两个不同请求重复消费同一份菜。
    const orderKey = placeOrderKey(K, op.date, op.slot, items, cart);
    const duplicate = await db
      .prepare(`SELECT meal_id AS mealId FROM op_seen WHERE op_id = ? AND kitchen_id = ?`)
      .bind(orderKey, K)
      .first<{ mealId: string | null }>();
    if (duplicate)
      return { ok: true, ...(duplicate.mealId ? { mealId: duplicate.mealId } : {}) };

    const targetId = await this.findSlot(op.date, op.slot);
    const mealId = targetId ?? crypto.randomUUID();

    const stmts: D1PreparedStatement[] = [];
    if (targetId) {
      // 合并：份数相加，已有的菜保留原来的 added_by
      stmts.push(db.prepare(`UPDATE meal SET rev = rev + 1, updated_at = ? WHERE id = ?`).bind(now, mealId));
      stmts.push(this.filterBought(mealId, "remove", new Set(demandOf(items).keys())));
    } else {
      stmts.push(
        db
          .prepare(
            `INSERT INTO meal (id, kitchen_id, ordered_by, ordered_at, meal_date, slot, rev, updated_at)
             VALUES (?,?,?,?,?,?,1,?)`,
          )
          .bind(mealId, K, userId, now, op.date, op.slot, now),
      );
    }
    for (const it of items) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO meal_item (meal_id, dish_id, qty, added_by) VALUES (?,?,?,?)
             ON CONFLICT(meal_id, dish_id) DO UPDATE SET qty = qty + excluded.qty`,
          )
          .bind(mealId, it.dishId, it.qty, userId),
        // 从点菜单扣掉这些份数，不够扣的删掉；别人刚加的份数不会被带走
        db
          .prepare(`UPDATE cart_item SET qty = qty - ?, updated_at = ? WHERE kitchen_id = ? AND dish_id = ?`)
          .bind(it.qty, now, K, it.dishId),
        db
          .prepare(`DELETE FROM cart_item WHERE kitchen_id = ? AND dish_id = ? AND qty <= 0`)
          .bind(K, it.dishId),
        this.statStmt(it.dishId, it.qty),
      );
    }
    stmts.push(this.opSeen(op.reqId, mealId, now));
    if (orderKey !== op.reqId) stmts.push(this.opSeen(orderKey, mealId, now));
    await db.batch(stmts);

    this.notify(who, "点好", op.date, op.slot, snap.today, items);
    return { ok: true, mealId };
  }

  private async saveMeal(
    op: Extract<RequestOp, { type: "saveMeal" }>,
    who: Attachment,
    snap: Snapshot,
  ): Promise<Result> {
    if (typeof op.mealId !== "string") return { ok: false, code: "invalid", reason: "参数错误" };
    const orig = await this.readMeal(op.mealId);
    if (!orig) return { ok: false, code: "not_found", reason: "订单不存在" };
    const today = snap.today;
    const owner = who.role === "owner";
    const now = Date.now();
    const origPast = isMealOver(orig.row.mealDate, orig.row.slot, now, today);
    if (origPast && !owner) return { ok: false, code: "forbidden", reason: "已过饭点，只有主人能修改订单" };
    if (orig.row.rev !== op.rev) return { ok: false, code: "conflict", reason: "订单已被修改，已刷新" };

    const items = normItems(op.items);
    if (!items) return { ok: false, code: "invalid", reason: "菜品数据有误" };
    // 空单 = 删除
    if (!items.length) return this.removeMeal(op.reqId, orig, who, today);

    if (!isSlot(op.slot)) return { ok: false, code: "invalid", reason: "用餐时间不正确" };
    if (!isMealDate(op.date))
      return { ok: false, code: "invalid", reason: "用餐日期不正确" };
    const targetPast = isMealOver(op.date, op.slot, now, today);
    if (targetPast && !owner)
      return { ok: false, code: "forbidden", reason: "已过饭点，只有主人能修改订单" };

    const db = this.env.DB;
    const userId = who.userId;
    const origAdder = new Map(orig.items.map((i) => [i.dishId, i.addedById]));
    const oldQty = new Map(orig.items.map((i) => [i.dishId, i.qty]));
    const newQty = new Map(items.map((i) => [i.dishId, i.qty]));
    const addedBy = (dishId: string) => origAdder.get(dishId) ?? userId;

    // 只有改了日期或餐别才会合并：旧数据同一天可能有多条晚餐，原地保存不能把它们并掉
    const moved = op.date !== orig.row.mealDate || op.slot !== orig.row.slot;
    const merge = op.mergeTarget;
    if (merge !== undefined && (!merge || typeof merge.id !== "string" || !merge.id
      || !Number.isSafeInteger(merge.rev) || merge.rev < 0))
      return { ok: false, code: "invalid", reason: "合并目标有误" };
    const targetId = moved ? await this.findSlot(op.date, op.slot, orig.row.id) : null;
    if (moved && targetId !== (merge?.id ?? null))
      return { ok: false, code: "conflict", reason: "目标餐订单已变更，请重新确认" };
    const stmts: D1PreparedStatement[] = [];
    let finalId = orig.row.id;

    // 按整单同名、同单位的合计量比较。换菜后盐仍是同样的半勺，无需重买。
    const previous = demandOf(orig.items);
    const required = demandOf(items);
    const keep = new Set<string>();
    for (const [name, amounts] of required) {
      if (coversDemand(previous.get(name), amounts)) keep.add(name);
    }

    if (targetId) {
      // 迁单时双方共用的食材需求增加，两边的旧勾选都不能直接沿用。
      finalId = targetId;
      const target = await this.readMeal(targetId);
      if (!target || target.row.rev !== merge?.rev)
        return { ok: false, code: "conflict", reason: "目标餐订单已变更，请重新确认" };
      const targetNames = new Set(demandOf(target.items).keys());
      for (const name of required.keys()) {
        if (targetNames.delete(name)) keep.delete(name);
      }
      stmts.push(this.filterBought(targetId, "keep", targetNames));
      for (const it of items) {
        stmts.push(
          db
            .prepare(
              `INSERT INTO meal_item (meal_id, dish_id, qty, added_by) VALUES (?,?,?,?)
               ON CONFLICT(meal_id, dish_id) DO UPDATE SET qty = qty + excluded.qty`,
            )
            .bind(targetId, it.dishId, it.qty, addedBy(it.dishId)),
        );
      }
      stmts.push(
        db.prepare(`UPDATE meal SET rev = rev + 1, updated_at = ? WHERE id = ?`).bind(now, targetId),
        db
          .prepare(
            `INSERT OR IGNORE INTO shopping_done (kitchen_id, meal_id, name, updated_at)
             SELECT kitchen_id, ?, name, updated_at FROM shopping_done WHERE meal_id = ?`,
          )
          .bind(targetId, orig.row.id),
        db.prepare(`DELETE FROM shopping_done WHERE meal_id = ?`).bind(orig.row.id),
        db.prepare(`DELETE FROM meal_review WHERE meal_id = ? AND kitchen_id = ?`).bind(orig.row.id, this.kitchenId),
        db.prepare(`DELETE FROM meal_item WHERE meal_id = ?`).bind(orig.row.id),
        db.prepare(`DELETE FROM meal WHERE id = ?`).bind(orig.row.id),
      );
    } else {
      // 整单覆盖：已存在的菜保留 added_by，新菜记当前用户
      stmts.push(db.prepare(`DELETE FROM meal_item WHERE meal_id = ?`).bind(orig.row.id));
      for (const it of items)
        stmts.push(
          db
            .prepare(`INSERT INTO meal_item (meal_id, dish_id, qty, added_by) VALUES (?,?,?,?)`)
            .bind(orig.row.id, it.dishId, it.qty, addedBy(it.dishId)),
        );
      stmts.push(
        db
          .prepare(`UPDATE meal SET meal_date = ?, slot = ?, rev = rev + 1, updated_at = ? WHERE id = ?`)
          .bind(op.date, op.slot, now, orig.row.id),
      );
    }

    // 在迁移勾选到目标单之前先清理原单，避免已移除的食材覆盖目标单的未买状态。
    stmts.unshift(this.filterBought(orig.row.id, "keep", keep));

    // 点过 X 次：按新旧份数差值调整（合并进目标单时目标单原有的份数早已计过，所以同样只看差值）
    for (const id of new Set([...oldQty.keys(), ...newQty.keys()])) {
      const delta = (newQty.get(id) ?? 0) - (oldQty.get(id) ?? 0);
      if (delta !== 0) stmts.push(this.statStmt(id, delta));
    }
    if (moved) stmts.unshift(this.moveSeen(op, finalId, now));
    else stmts.push(this.opSeen(op.reqId, finalId, now));
    await db.batch(stmts);

    // 涉及待吃订单才推送（改已吃订单不推）
    if (orig.row.mealDate >= today || op.date >= today)
      this.notify(who, "改了", op.date, op.slot, today, items);
    return { ok: true, mealId: finalId };
  }

  private async deleteMeal(
    op: Extract<RequestOp, { type: "deleteMeal" }>,
    who: Attachment,
    snap: Snapshot,
  ): Promise<Result> {
    if (typeof op.mealId !== "string") return { ok: false, code: "invalid", reason: "参数错误" };
    const orig = await this.readMeal(op.mealId);
    if (!orig) return { ok: false, code: "not_found", reason: "订单不存在" };
    if (who.role !== "owner" && isMealOver(orig.row.mealDate, orig.row.slot, Date.now(), snap.today))
      return { ok: false, code: "forbidden", reason: "已过饭点，只有主人能删除订单" };
    return this.removeMeal(op.reqId, orig, who, snap.today);
  }

  /** 删单：订单、明细、勾选一起删，dish_stat 减回。调用方负责权限 */
  private async removeMeal(
    reqId: string,
    orig: { row: MealRow; items: StoredItem[] },
    who: Attachment,
    today: string,
  ): Promise<Result> {
    const db = this.env.DB;
    const id = orig.row.id;
    const stmts: D1PreparedStatement[] = [
      db.prepare(`DELETE FROM meal_item WHERE meal_id = ?`).bind(id),
      db.prepare(`DELETE FROM shopping_done WHERE meal_id = ?`).bind(id),
      db.prepare(`DELETE FROM meal_review WHERE meal_id = ? AND kitchen_id = ?`).bind(id, this.kitchenId),
      db.prepare(`DELETE FROM meal WHERE id = ? AND kitchen_id = ?`).bind(id, this.kitchenId),
      ...orig.items.map((i) => this.statStmt(i.dishId, -i.qty)),
      this.opSeen(reqId, null, Date.now()),
    ];
    await db.batch(stmts);
    if (orig.row.mealDate >= today)
      this.notify(who, "删了", orig.row.mealDate, orig.row.slot, today, orig.items, true);
    return { ok: true };
  }

  private async buy(op: Extract<RequestOp, { type: "buy" }>, snap: Snapshot): Promise<Result> {
    if (!Array.isArray(op.mealIds) || op.mealIds.some((id) => typeof id !== "string" || !id)
      || typeof op.name !== "string" || !op.name || typeof op.done !== "boolean")
      return { ok: false, code: "invalid", reason: "参数错误" };
    const ids = [...new Set(op.mealIds)];
    if (!ids.length || ids.length > 80) return { ok: false, code: "invalid", reason: "参数错误" };

    // 所有改餐操作串行执行并刷新快照。直接用同一厨房的待吃订单校验，省去两次 D1 查询。
    const meals = new Map(snap.meals.map((m) => [m.id, m]));
    const using: string[] = [];
    for (const id of ids) {
      const meal = meals.get(id);
      if (!meal) return { ok: false, code: "not_found", reason: "订单已变更，已刷新" };
      const amounts = demandOf(meal.items).get(op.name);
      if (!amounts) continue;
      // 一次跨单勾选按整行校验，任一单加量都不能把这次勾选当作全部买齐。
      if (!matchesBuyDemand(op.demand?.[id], meal.rev, amounts))
        return { ok: false, code: "conflict", reason: "食材用量已变更，请重新确认" };
      using.push(id);
    }
    if (!using.length) return { ok: false, code: "invalid", reason: "清单中没有该食材，已刷新" };

    // 新增只覆盖实际使用该食材的订单，取消时也清掉指定订单中可能残留的旧勾选。
    const existing = new Set(snap.bought.filter((mark) => mark.name === op.name).map((mark) => mark.mealId));
    const mealIds = (op.done ? using : ids).filter((id) => existing.has(id) !== op.done);
    const db = this.env.DB;
    const now = Date.now();
    if (!mealIds.length) {
      // 操作已经满足也要去重，防止同号重试覆盖后续取消。
      await this.opSeen(op.reqId, null, now).run();
      if (this.broadcastPending) this.broadcast();
      return { ok: true };
    }
    const change: BoughtChange = { mealIds, name: op.name, done: op.done };
    const targets = JSON.stringify(mealIds);
    const write = op.done
      ? db.prepare(
          `INSERT OR IGNORE INTO shopping_done (kitchen_id, meal_id, name, updated_at)
           SELECT ?, value, ?, ? FROM json_each(?)`,
        ).bind(this.kitchenId, op.name, now, targets)
      : db.prepare(
          `DELETE FROM shopping_done WHERE kitchen_id = ? AND name = ? AND meal_id IN (SELECT value FROM json_each(?))`,
        ).bind(this.kitchenId, op.name, targets);
    await db.batch([write, this.opSeen(op.reqId, null, now)]);
    snap.bought = applyBoughtChange(snap.bought, change);
    snap.seq = this.snapshotSeq(snap.today);
    this.broadcast(change);
    return { ok: true };
  }

  /** 下单 / 改单 / 删单后给主人手机推 Bark；失败只吞掉，不影响写入 */
  private notify(who: Attachment, verb: string, date: string, slot: number, today: string, items: Item[], noDishes = false) {
    const url = this.env.BARK_URL;
    if (!url) return;
    const title = mealTitle(date, slot, today);
    const dishes = items
      .map((i) => `${DISH_NAME.get(i.dishId) ?? i.dishId}${i.qty > 1 ? `×${i.qty}` : ""}`)
      .join("、");
    const total = items.reduce((n, i) => n + i.qty, 0);
    const rawName = who.name ?? "有人";
    const isMouse = rawName === "xxl";
    const name = isMouse ? "你的鼠宝" : rawName;
    const emoji = isMouse ? "🐹" : "🍽️";
    const body = noDishes
      ? `🥺 ${name}取消了【${title}】的菜单`
      : verb === "改了"
        ? `${emoji} ${name}改了【${title}】的菜单（共 ${total} 道）：${dishes}，记得看看哦～`
        : `${emoji} ${name}点好【${title}】啦（共 ${total} 道）：${dishes}，快去看看呀～`;
    this.state.waitUntil(
      (async () => {
        try {
          await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              title: `投喂小灶台 · ${title}`,
              body,
              group: "tidy-cookbook",
              level: "timeSensitive",
              isArchive: "1",
            }),
          });
        } catch {
          /* ignore */
        }
      })(),
    );
  }

  /** 休眠前建立的旧连接没带 name，回表查一次 */
  private async nameOf(userId: string): Promise<string | null> {
    const r = await this.env.DB.prepare(`SELECT display_name AS n FROM user WHERE id = ?`)
      .bind(userId)
      .first<{ n: string }>();
    return normalizeName(r?.n) ?? "食客";
  }

  private broadcast(change?: BoughtChange, receipt?: { ws: WebSocket; cartOpId: string }) {
    if (!this.snap) return;
    // 跨日或上次刷新失败时，需要用完整状态补齐其他设备缺失的变更。
    const message: ServerMessage = change && !this.broadcastPending
      ? { type: "boughtDelta", seq: this.snap.seq, ...change }
      : { type: "snapshot", ...this.snap };
    const msg = JSON.stringify(message);
    for (const ws of this.state.getWebSockets()) {
      try {
        const who = (ws.deserializeAttachment() ?? {}) as Attachment;
        if ((who.v ?? 0) < PROTOCOL_VERSION) {
          this.tooOld(ws, who);
          continue;
        }
        if (receipt?.ws === ws) this.send(ws, { type: "snapshot", ...this.snap, cartOpId: receipt.cartOpId });
        else ws.send(msg);
      } catch {
        /* 连接已断，忽略 */
      }
    }
    if (this.broadcastPending) {
      this.state.storage.kv.delete("broadcastPending");
      this.broadcastPending = false;
    }
  }

  async webSocketClose(ws: WebSocket, code: number) {
    try {
      ws.close(code, "bye");
    } catch {
      /* 已关闭 */
    }
  }

  async webSocketError() {
    /* 交给平台回收 */
  }
}
