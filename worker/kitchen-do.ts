/**
 * 一个厨房 = 一个 Durable Object 实例。
 *
 * 免费版有两个坑，这里都绕开了：
 *  1. 每条 WebSocket 消息都算一次 DO 请求（100k/天）。所以只在真正变更时广播，
 *     心跳交给 setWebSocketAutoResponse —— 平台层直接回 pong，不唤醒 DO、不计请求。
 *  2. duration 按 GB-s 计费。用 Hibernation API（acceptWebSocket 而非 accept），
 *     空闲时对象休眠，不产生 duration 费用。
 *
 * 数据分两层：
 *  - 点菜单（cart_item）：随时可改，set / removeMany / clear 走离线队列，按 opId 去重和回执。
 *  - 订单（meal + meal_item）：一个「就餐日期 + 餐别」一张。placeOrder / saveMeal / deleteMeal / buy
 *    必须在线、带 reqId、回 ack；reqId 记进 op_seen，重发不会重复执行。
 *
 * 所有消息串行处理（enqueue）：D1 调用会让出执行权，不串行的话两条消息会交错读写。
 */

import { ingredientNames } from "../src/data/ingredients";
import { RAW } from "../src/data/raw";
import { normalizeName } from "./auth";
import { assembleMeals, ITEM_COLS, MEAL_COLS, type ItemRow, type MealRow as DbMealRow } from "./meals";
import {
  isMealDate,
  isMealOver,
  isSlot,
  mealDayOf,
  mealTitle,
} from "../src/lib/meal-time";
import {
  applyBoughtChange,
  PROTOCOL_VERSION,
  type BoughtChange,
  type BoughtMark,
  type CartItem,
  type RequestOp,
  type ServerMessage,
  type Snapshot,
} from "../src/lib/protocol";
import { hasCartQuantities, placeOrderKey, type CartVersion } from "./order-consistency";

/** dishId → 菜名，只用来拼通知文案和校验 dishId */
const DISH_NAME = new Map<string, string>(RAW.map((r) => [String(r[0]), r[1]]));

/**
 * dishId → 这道菜用到的食材名。买菜清单按食材名合并，勾选以（订单, 食材名）为键。
 * 服务端自己算，菜被删时才能可靠地清掉对应勾选（不依赖客户端，多设备不会互相覆盖）。
 */
const DISH_INGREDIENTS = new Map<string, string[]>(RAW.map((r) => [String(r[0]), ingredientNames(r[6])]));

/** 一组菜用到的食材名 */
function ingredientsOf(dishIds: Iterable<string>): Set<string> {
  const names = new Set<string>();
  for (const id of dishIds) for (const n of DISH_INGREDIENTS.get(id) ?? []) names.add(n);
  return names;
}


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
type Result = { ok: true; mealId?: string } | { ok: false; code?: "conflict" | "forbidden" | "invalid" | "not_found"; reason: string };

const OLD_VERSION = "页面已更新，请刷新";
const BUSY = "服务器出错了，请重试";

/** 校验并合并 items：dishId 必须存在，qty 必须是正整数；重复的菜份数相加。非法返回 null */
function normItems(raw: unknown): Item[] | null {
  if (!Array.isArray(raw)) return null;
  const m = new Map<string, number>();
  for (const it of raw) {
    if (!it || typeof it !== "object") return null;
    const { dishId, qty } = it as { dishId?: unknown; qty?: unknown };
    if (typeof dishId !== "string" || !DISH_NAME.has(dishId)) return null;
    if (typeof qty !== "number" || !Number.isSafeInteger(qty) || qty <= 0) return null;
    m.set(dishId, (m.get(dishId) ?? 0) + qty);
  }
  return [...m].map(([dishId, qty]) => ({ dishId, qty }));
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
    const [items, meals, mealItems, bought, stats] = await db.batch([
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

    // v3 的勾选只发差量，旧页面必须先升级，不能继续用快照猜测点菜单回执。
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

  private sendSnapshot(ws: WebSocket, snap: Snapshot) {
    if (this.broadcastPending) this.broadcast();
    else this.send(ws, { type: "snapshot", ...snap });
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

    const isRequest = type === "placeOrder" || type === "saveMeal" || type === "deleteMeal" || type === "buy";
    const isCart = type === "set" || type === "removeMany" || type === "clear";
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
    if (op.type !== "set" && who.role !== "owner") {
      return reject("只有主人能批量删除或清空点菜单", "forbidden");
    }

    const db = this.env.DB;
    const K = this.kitchenId;
    const key = `cart:${K}:${who.userId}:${opId}`;
    if (await this.seen(key)) {
      this.sendSnapshot(ws, snap);
      return ack();
    }

    const now = Date.now();
    let write: D1PreparedStatement;
    let items: CartItem[];
    switch (op.type) {
      case "set": {
        const { dishId, qty } = op;
        if (typeof dishId !== "string" || !dishId || typeof qty !== "number" || !Number.isSafeInteger(qty) || qty < 0)
          return reject("菜品或份数有误");
        if (qty === 0) {
          write = db.prepare(`DELETE FROM cart_item WHERE kitchen_id = ? AND dish_id = ?`).bind(K, dishId);
          items = snap.items.filter((i) => i.dishId !== dishId);
        } else {
          if (!DISH_NAME.has(dishId)) return reject("菜品不存在");
          const found = snap.items.find((i) => i.dishId === dishId);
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
    this.broadcast();
    ack();
  }

  // ───────────────────────── 订单类操作 ─────────────────────────

  /** 去重 → 执行 → 广播新状态 → 回 ack */
  private async handleRequest(ws: WebSocket, op: RequestOp, who: Attachment, snap: Snapshot) {
    const reqId = op.reqId;
    const ack = (r: Result) => this.send(ws, {
      type: "ack", reqId, ...r, ...(op.type === "buy" && r.ok ? { seq: snap.seq } : {}),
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
      stmts.push(this.filterBought(mealId, "remove", ingredientsOf(items.map((i) => i.dishId))));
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
    const targetId = moved ? await this.findSlot(op.date, op.slot, orig.row.id) : null;
    const stmts: D1PreparedStatement[] = [];
    let finalId = orig.row.id;

    // 勾选没有数量信息。只保留仍需且没有新增用量的食材，减量不必重新购买。
    const required = ingredientsOf(newQty.keys());
    const keep = new Set(required);
    for (const { dishId, qty } of items) {
      if (qty <= (oldQty.get(dishId) ?? 0)) continue;
      for (const name of DISH_INGREDIENTS.get(dishId) ?? []) keep.delete(name);
    }

    if (targetId) {
      // 迁单时双方共用的食材需求增加，两边的旧勾选都不能直接沿用。
      finalId = targetId;
      const target = await this.readMeal(targetId);
      const targetNames = ingredientsOf((target?.items ?? []).map((i) => i.dishId));
      for (const name of required) {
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
    stmts.push(this.opSeen(op.reqId, finalId, now));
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
      if (meal.items.some((item) => DISH_INGREDIENTS.get(item.dishId)?.includes(op.name))) using.push(id);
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

  private broadcast(change?: BoughtChange) {
    if (!this.snap) return;
    // 跨日或上次刷新失败时，需要用完整状态补齐其他设备缺失的变更。
    const message: ServerMessage = change && !this.broadcastPending
      ? { type: "boughtDelta", seq: this.snap.seq, ...change }
      : { type: "snapshot", ...this.snap };
    const msg = JSON.stringify(message);
    for (const ws of this.state.getWebSockets()) {
      try {
        ws.send(msg);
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
