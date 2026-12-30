import { RAW } from "../src/data/raw";
import { normalizeName, type SessionUser } from "./auth";
import type { Env } from "./index";

// 自制菜谱只用于展示，不加入点菜、计划和统计的原菜白名单。
const dishIds = new Set(RAW.map(([id]) => String(id)));
const sizes = [224, 512, 800] as const;
type Size = (typeof sizes)[number];
const maxBytes = { 224: 256 * 1024, 512: 512 * 1024, 800: 1024 * 1024 };
const uploadWindowMs = 60 * 60 * 1000;
const mime = "image/webp";
type Fields = Record<string, unknown>;
type Media = {
  id: string;
  logId: string;
  mime: string;
  width: number;
  height: number;
  sizeBytes: number;
  createdAt: number;
};

class RequestError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

// 同时限制带 Content-Length 和分块传输的请求，解析 multipart / base64 前先封顶。
async function boundedBody(req: Request, max: number) {
  const tooLarge = new RequestError(413, "上传内容过大");
  if (Number(req.headers.get("Content-Length")) > max) throw tooLarge;
  const reader = req.body?.getReader();
  if (!reader) throw new RequestError(400, "缺少请求内容");
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > max) {
      await reader.cancel();
      throw tooLarge;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new Response(bytes, { headers: { "Content-Type": req.headers.get("Content-Type") ?? "" } });
}

async function readJson(req: Request, max = 16 * 1024): Promise<Fields> {
  const body = await boundedBody(req, max);
  const value = await body.json().catch(() => null);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RequestError(400, "需要 JSON 对象");
  return value as Fields;
}

function text(value: unknown, max: number) {
  if (value == null) return "";
  if (typeof value !== "string" || [...value].length > max) throw new RequestError(400, "文字格式不对或过长");
  return value.trim();
}

function idOf(value: unknown) {
  const id = text(value, 128);
  if (!id) throw new RequestError(400, "缺少 ID");
  return id;
}

function dishOf(value: unknown) {
  const dishId = typeof value === "number" ? String(value) : idOf(value);
  if (!dishIds.has(dishId)) throw new RequestError(400, "菜品不存在");
  return dishId;
}

function lines(value: unknown) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 100) throw new RequestError(400, "食材或步骤格式不对");
  return value.map((line) => text(line, 500)).filter(Boolean);
}

async function requireAuthor(
  db: D1Database, user: SessionUser, table: "cooking_log" | "custom_recipe", id: string,
) {
  const row = await db.prepare(`
    SELECT r.author_id AS authorId, u.display_name AS authorName, r.created_at AS createdAt
      FROM ${table} r LEFT JOIN user u ON u.id = r.author_id AND u.kitchen_id = r.kitchen_id
     WHERE r.kitchen_id = ? AND r.id = ?
  `).bind(user.kitchenId, id).first<{ authorId: string; authorName: string | null; createdAt: number }>();
  if (!row) throw new RequestError(404, "未找到记录");
  if (user.role !== "owner" && row.authorId !== user.id) throw new RequestError(403, "只有作者或主人能操作");
  return { ...row, authorName: normalizeName(row.authorName) ?? "家人" };
}

async function listLogs(db: D1Database, user: SessionUser, params: URLSearchParams) {
  const filters = ["l.kitchen_id = ?"];
  const values: unknown[] = [user.kitchenId];
  if (params.get("dishId")) {
    filters.push("l.dish_id = ?");
    values.push(dishOf(params.get("dishId")));
  }
  if (params.get("mealId")) {
    filters.push("l.meal_id = ?");
    values.push(idOf(params.get("mealId")));
  }
  const before = params.get("before");
  if (before) {
    const cursor = /^(\d+)\|([a-zA-Z0-9-]{1,128})$/.exec(before);
    if (!cursor || !Number.isSafeInteger(Number(cursor[1]))) throw new RequestError(400, "游标格式不对");
    filters.push("(l.cooked_at, l.id) < (?, ?)");
    values.push(Number(cursor[1]), cursor[2]);
  }
  const limit = Math.min(Number(params.get("limit") || 30), 50);
  if (!Number.isInteger(limit) || limit < 1) throw new RequestError(400, "分页数量无效");

  const { results } = await db.prepare(`
    SELECT l.id, l.author_id AS authorId, u.display_name AS authorName,
           l.dish_id AS dishId, l.meal_id AS mealId, l.note, l.cooked_at AS cookedAt, l.created_at AS createdAt
      FROM cooking_log l LEFT JOIN user u ON u.id = l.author_id AND u.kitchen_id = l.kitchen_id
     WHERE ${filters.join(" AND ")} ORDER BY l.cooked_at DESC, l.id DESC LIMIT ?
  `).bind(...values, limit + 1).all<{ id: string; authorName: string | null; cookedAt: number }>();
  const hasMore = results.length > limit;
  const logs = results.slice(0, limit).map((row) => ({
    ...row, authorName: normalizeName(row.authorName) ?? "家人", media: [] as Media[],
  }));
  if (logs.length) {
    const byId = new Map(logs.map((log) => [log.id, log]));
    const photos = await db.prepare(`
      SELECT id, log_id AS logId, mime, width, height, size_bytes AS sizeBytes, created_at AS createdAt
        FROM cooking_media WHERE kitchen_id = ? AND log_id IN (${logs.map(() => "?").join(",")})
       ORDER BY created_at, id
    `).bind(user.kitchenId, ...byId.keys()).all<Media>();
    for (const media of photos.results) byId.get(media.logId)?.media.push(media);
  }
  const last = logs.at(-1);
  return json({ logs, hasMore, nextCursor: hasMore && last ? `${last.cookedAt}|${last.id}` : null });
}

async function createLog(db: D1Database, user: SessionUser, body: Fields) {
  const dishId = body.dishId == null ? null : dishOf(body.dishId);
  const mealId = body.mealId == null ? null : idOf(body.mealId);
  const note = text(body.note, 2000);
  if (!dishId && !mealId && !note) throw new RequestError(400, "请选择菜品、订单或填写记录");
  const createdAt = Date.now();
  const cookedAt = body.cookedAt ?? createdAt;
  if (typeof cookedAt !== "number" || !Number.isSafeInteger(cookedAt) || cookedAt < 0 || cookedAt > 8.64e15)
    throw new RequestError(400, "做菜时间无效");

  const id = crypto.randomUUID();
  const inserted = await db.prepare(`
    INSERT INTO cooking_log (id, kitchen_id, author_id, dish_id, meal_id, note, cooked_at, created_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?
     WHERE ? IS NULL OR EXISTS (SELECT 1 FROM meal WHERE id = ? AND kitchen_id = ?)
    RETURNING id
  `).bind(id, user.kitchenId, user.id, dishId, mealId, note, cookedAt, createdAt,
    mealId, mealId, user.kitchenId).first();
  if (!inserted) throw new RequestError(404, "未找到该订单");
  return json({ ok: true, log: {
    id, authorId: user.id, authorName: user.displayName, dishId, mealId, note, cookedAt, createdAt, media: [],
  } });
}

// 只接受静态 WebP。核对 RIFF 长度、分块边界和真实帧尺寸，不能只信文件名或 VP8X 画布。
function webpDimensions(bytes: Uint8Array, size: Size) {
  const invalid = new RequestError(400, `${size} 档需为有效的静态 WebP 图片`);
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  const u32 = (at: number) => data.getUint32(at, true);
  const u24 = (at: number) => data.getUint16(at, true) + (bytes[at + 2] << 16);
  if (bytes.length < 26 || tag(0) !== "RIFF" || u32(4) !== bytes.length - 8 || tag(8) !== "WEBP")
    throw invalid;

  let canvas: { width: number; height: number } | undefined;
  let frame: { width: number; height: number } | undefined;
  for (let offset = 12; offset < bytes.length;) {
    const at = offset + 8;
    if (at > bytes.length) throw invalid;
    const kind = tag(offset);
    const length = u32(offset + 4);
    const end = at + length + (length % 2);
    if (end > bytes.length || (length % 2 && bytes[end - 1] !== 0)) throw invalid;
    if (kind === "VP8X") {
      if (offset !== 12 || length !== 10 || (bytes[at] & 0xc3) || u24(at + 1)) throw invalid;
      canvas = { width: u24(at + 4) + 1, height: u24(at + 7) + 1 };
    } else if (kind === "VP8 ") {
      if (frame || length <= 10 || (bytes[at] & 0x11) !== 0x10 ||
          (u24(at) >>> 5) >= length - 10 || u24(at + 3) !== 0x2a019d) throw invalid;
      frame = { width: data.getUint16(at + 6, true) & 0x3fff, height: data.getUint16(at + 8, true) & 0x3fff };
    } else if (kind === "VP8L") {
      if (frame || length <= 5 || bytes[at] !== 0x2f || (bytes[at + 4] & 0xe0)) throw invalid;
      const bits = u32(at + 1);
      frame = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    } else if (!canvas || !["ALPH", "ICCP", "EXIF", "XMP "].includes(kind)) {
      throw invalid;
    }
    offset = end;
  }
  if (!frame || !frame.width || !frame.height ||
      (canvas && (canvas.width !== frame.width || canvas.height !== frame.height))) throw invalid;
  if (Math.max(frame.width, frame.height) > size) throw new RequestError(400, `${size} 档图片尺寸过大`);
  return frame;
}

async function readPhoto(value: unknown, size: Size, multipart: boolean) {
  const tooLarge = new RequestError(413, `${size} 档图片文件过大`);
  const invalid = new RequestError(400, `请上传 ${size} 档 WebP 图片`);
  let bytes: Uint8Array;
  if (multipart) {
    if (!(value instanceof Blob) || value.type !== mime) throw invalid;
    if (value.size > maxBytes[size]) throw tooLarge;
    bytes = new Uint8Array(await value.arrayBuffer());
  } else {
    if (typeof value !== "string") throw invalid;
    const encoded = value.replace(/^data:image\/webp;base64,/, "");
    if (encoded.length > Math.ceil(maxBytes[size] / 3) * 4) throw tooLarge;
    try {
      bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    } catch {
      throw invalid;
    }
    if (bytes.length > maxBytes[size]) throw tooLarge;
  }
  return { size, bytes, ...webpDimensions(bytes, size) };
}

const mediaKey = (prefix: string, size: Size) => `${prefix}/${size}.webp`;
const unavailable = () => new RequestError(503, "图片存储暂不可用，请稍后再试");

async function uploadMedia(req: Request, env: Env, user: SessionUser) {
  const bucket = env.COOKING_MEDIA;
  if (!bucket) throw unavailable();
  const type = req.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  const multipart = type === "multipart/form-data";
  let fields: Fields;
  if (multipart) {
    const body = await boundedBody(req, 2 * 1024 * 1024);
    const form = await body.formData().catch(() => null);
    if (!form) throw new RequestError(400, "图片表单无效");
    fields = {};
    for (const key of ["logId", ...sizes.map(String)]) {
      const entries = form.getAll(key);
      if (entries.length !== 1) throw new RequestError(400, `需提供一个 ${key} 字段`);
      fields[key] = entries[0];
    }
  } else {
    if (type !== "application/json") throw new RequestError(415, "请使用 multipart/form-data 或 JSON");
    fields = await readJson(req, 3 * 1024 * 1024);
  }
  const logId = idOf(fields.logId);
  await requireAuthor(env.DB, user, "cooking_log", logId);
  const photos = await Promise.all(sizes.map((size) => readPhoto(fields[size], size, multipart)));
  const { width, height } = photos[2];
  const sizeBytes = photos.reduce((sum, photo) => sum + photo.bytes.length, 0);
  const id = crypto.randomUUID();
  const prefix = `cooking/${encodeURIComponent(user.kitchenId)}/${id}`;
  const createdAt = Date.now();

  // 先登记未发布的键。即使请求在 R2 写入中途被终止，定时任务也能找回这些对象。
  await env.DB.prepare(`
    INSERT INTO cooking_media (id, log_id, kitchen_id, r2_key_prefix, mime, width, height, size_bytes, created_at)
    VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)
  `).bind(id, user.kitchenId, prefix, mime, width, height, sizeBytes, createdAt).run();
  // 等所有写入结束再补偿删除，避免慢写在删除之后落地。发布前再次确认记录仍在本厨房。
  const writes = await Promise.allSettled(photos.map(async ({ size, bytes }) => {
    await bucket.put(mediaKey(prefix, size), bytes, { httpMetadata: { contentType: mime } });
  }));
  try {
    if (writes.some((r) => r.status === "rejected")) throw unavailable();
    const published = await env.DB.prepare(`
      UPDATE cooking_media SET log_id = ?
       WHERE id = ? AND kitchen_id = ? AND created_at >= ? AND EXISTS (
         SELECT 1 FROM cooking_log WHERE id = ? AND kitchen_id = ? AND (author_id = ? OR ? = 'owner')
       )
      RETURNING id
    `).bind(logId, id, user.kitchenId, Date.now() - uploadWindowMs, logId, user.kitchenId, user.id, user.role).first();
    if (!published) throw new RequestError(404, "未找到记录");
  } catch (error) {
    await purgeOrphanMedia(env, { kitchenId: user.kitchenId, ids: [id] });
    throw error;
  }
  const media: Media = { id, logId, mime, width, height, sizeBytes, createdAt };
  return json({ ok: true, media });
}

// 记录删除后，仍被菜谱或封面引用的图片继续可读。无引用的行只供重试清理，不能重新关联。
const referenced = `(
  EXISTS (SELECT 1 FROM dish_cover d WHERE d.kitchen_id = m.kitchen_id AND d.media_id = m.id)
  OR EXISTS (SELECT 1 FROM custom_recipe r WHERE r.kitchen_id = m.kitchen_id AND r.media_id = m.id)
)`;
const visibleMedia = `FROM cooking_media m WHERE m.id = ? AND m.kitchen_id = ?
  AND (m.log_id IS NOT NULL OR ${referenced})`;

async function readMedia(env: Env, user: SessionUser, path: string) {
  const match = /^\/api\/cooking-media\/([^/]+)\/(224|512|800)$/.exec(path);
  if (!match) throw new RequestError(404, "图片地址无效");
  if (!env.COOKING_MEDIA) throw unavailable();
  const row = await env.DB.prepare(`SELECT m.r2_key_prefix ${visibleMedia}`)
    .bind(match[1], user.kitchenId).first<{ r2_key_prefix: string }>();
  if (!row) throw new RequestError(404, "未找到图片");
  const object = await env.COOKING_MEDIA.get(mediaKey(row.r2_key_prefix, Number(match[2]) as Size))
    .catch(() => { throw unavailable(); });
  if (!object) throw new RequestError(404, "未找到图片");
  return new Response(object.body, { headers: {
    "Content-Type": mime,
    "Cache-Control": "private, max-age=31536000, immutable",
    "Vary": "Cookie, Authorization",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
  } });
}

// HTTP 只清理本次释放的照片。定时任务额外回收失败和中断的上传，给并发上传留出一小时。
// 先删 R2 再删 D1，失败时仍有键可重试。无引用的行不能通过 API 重新关联。
export async function purgeOrphanMedia(env: Env, released?: { kitchenId: string; ids: string[] }) {
  const bucket = env.COOKING_MEDIA;
  if (!bucket || released?.ids.length === 0) return;
  try {
    // 分批保持在 D1 的参数数量限制内。
    const batchSize = 50;
    for (let start = 0; start < (released?.ids.length ?? 1); start += batchSize) {
      const ids = released?.ids.slice(start, start + batchSize);
      const filter = ids ? `m.kitchen_id = ? AND m.id IN (${ids.map(() => "?").join(",")})` : "m.created_at < ?";
      const args = released && ids ? [released.kitchenId, ...ids] : [Date.now() - uploadWindowMs];
      const { results } = await env.DB.prepare(`
        SELECT m.id, m.r2_key_prefix FROM cooking_media m
         WHERE m.log_id IS NULL AND ${filter} AND NOT ${referenced} LIMIT ${batchSize}
      `).bind(...args).all<{ id: string; r2_key_prefix: string }>();
      if (!results.length) continue;
      await bucket.delete(results.flatMap((row) => sizes.map((size) => mediaKey(row.r2_key_prefix, size))));
      await env.DB.prepare(`
        DELETE FROM cooking_media WHERE log_id IS NULL AND id IN (${results.map(() => "?").join(",")})
      `).bind(...results.map((row) => row.id)).run();
    }
  } catch {
    console.warn("做菜图片清理未完成，将在下次清理时重试");
  }
}

// 在同一个 D1 批次里读旧引用和执行变更，避免并发覆盖时遗漏原图。
async function changeReferences(
  env: Env, kitchenId: string, previous: D1PreparedStatement, change: D1PreparedStatement,
) {
  const [before, after] = await env.DB.batch<{ mediaId: string | null }>([previous, change]);
  const ids = before.results.flatMap((row) => row.mediaId ? [row.mediaId] : []);
  await purgeOrphanMedia(env, { kitchenId, ids });
  return after.results[0];
}

function currentCover(db: D1Database, kitchenId: string, dishId: string) {
  return db.prepare("SELECT media_id AS mediaId FROM dish_cover WHERE kitchen_id = ? AND dish_id = ?")
    .bind(kitchenId, dishId);
}

async function putCover(env: Env, user: SessionUser, body: Fields) {
  const dishId = dishOf(body.dishId);
  const mediaId = idOf(body.mediaId);
  const updatedAt = Date.now();
  const upsert = env.DB.prepare(`
    INSERT INTO dish_cover (kitchen_id, dish_id, media_id, updated_by, updated_at)
    SELECT m.kitchen_id, ?, m.id, ?, ? ${visibleMedia}
    ON CONFLICT(kitchen_id, dish_id) DO UPDATE SET
      media_id = excluded.media_id, updated_by = excluded.updated_by, updated_at = excluded.updated_at
    RETURNING dish_id AS dishId, media_id AS mediaId, updated_by AS updatedBy, updated_at AS updatedAt
  `).bind(dishId, user.id, updatedAt, mediaId, user.kitchenId);
  const cover = await changeReferences(env, user.kitchenId, currentCover(env.DB, user.kitchenId, dishId), upsert);
  if (!cover) throw new RequestError(404, "未找到图片");
  return json({ ok: true, cover });
}

async function listRecipes(db: D1Database, user: SessionUser) {
  const { results } = await db.prepare(`
    SELECT r.id, r.author_id AS authorId, u.display_name AS authorName, r.title, r.note,
           r.ingredients_json AS ingredients, r.steps_json AS steps,
           r.media_id AS mediaId, r.source_log_id AS sourceLogId, r.created_at AS createdAt
      FROM custom_recipe r LEFT JOIN user u ON u.id = r.author_id AND u.kitchen_id = r.kitchen_id
     WHERE r.kitchen_id = ? ORDER BY r.created_at DESC, r.id DESC
  `).bind(user.kitchenId).all<{ authorName: string | null; ingredients: string; steps: string }>();
  return json({ recipes: results.map((r) => ({
    ...r, authorName: normalizeName(r.authorName) ?? "家人",
    ingredients: JSON.parse(r.ingredients), steps: JSON.parse(r.steps),
  })) });
}

// POST 无 id 时新建；携带已有 id 时整份替换，保留原作者和创建时间。
async function saveRecipe(env: Env, user: SessionUser, body: Fields) {
  const db = env.DB;
  const title = text(body.title, 80);
  if (!title) throw new RequestError(400, "请填写菜谱名称");
  const note = text(body.note, 2000);
  const ingredients = lines(body.ingredients);
  const steps = lines(body.steps);
  const mediaId = body.mediaId == null ? null : idOf(body.mediaId);
  const sourceLogId = body.sourceLogId == null ? null : idOf(body.sourceLogId);
  const editing = body.id != null;
  const id = editing ? idOf(body.id) : crypto.randomUUID();
  const author = editing
    ? await requireAuthor(db, user, "custom_recipe", id)
    : { authorId: user.id, authorName: user.displayName, createdAt: Date.now() };
  const values = [title, note, JSON.stringify(ingredients), JSON.stringify(steps), mediaId, sourceLogId];
  const validRefs = `(? IS NULL OR EXISTS (SELECT 1 FROM cooking_log WHERE id = ? AND kitchen_id = ?))
    AND (? IS NULL OR EXISTS (SELECT 1 ${visibleMedia}))`;
  const refs = [sourceLogId, sourceLogId, user.kitchenId, mediaId, mediaId, user.kitchenId];
  const saved = editing
    ? await changeReferences(env, user.kitchenId,
        db.prepare("SELECT media_id AS mediaId FROM custom_recipe WHERE kitchen_id = ? AND id = ?")
          .bind(user.kitchenId, id),
        db.prepare(`
          UPDATE custom_recipe SET title = ?, note = ?, ingredients_json = ?, steps_json = ?, media_id = ?, source_log_id = ?
           WHERE kitchen_id = ? AND id = ? AND ${validRefs} RETURNING id
        `).bind(...values, user.kitchenId, id, ...refs))
    : await db.prepare(`
        INSERT INTO custom_recipe (id, kitchen_id, author_id, title, note,
          ingredients_json, steps_json, media_id, source_log_id, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${validRefs} RETURNING id
      `).bind(id, user.kitchenId, user.id, ...values, author.createdAt, ...refs).first();
  if (!saved) throw new RequestError(404, "未找到记录或图片");
  return json({ ok: true, recipe: { id, ...author, title, note, ingredients, steps, mediaId, sourceLogId } });
}

async function removeEntry(req: Request, url: URL, env: Env, user: SessionUser) {
  const body = req.body ? await readJson(req) : {};
  const { DB } = env;
  const { kitchenId } = user;
  if (url.pathname === "/api/dish-covers") {
    const dishId = dishOf(body.dishId ?? url.searchParams.get("dishId"));
    await changeReferences(env, kitchenId, currentCover(DB, kitchenId, dishId),
      DB.prepare("DELETE FROM dish_cover WHERE kitchen_id = ? AND dish_id = ?").bind(kitchenId, dishId));
  } else {
    const table = url.pathname === "/api/cooking-logs" ? "cooking_log" : "custom_recipe";
    const id = idOf(body.id ?? url.searchParams.get("id"));
    await requireAuthor(DB, user, table, id);
    const previous = DB.prepare(table === "cooking_log"
      ? "SELECT id AS mediaId FROM cooking_media WHERE kitchen_id = ? AND log_id = ?"
      : "SELECT media_id AS mediaId FROM custom_recipe WHERE kitchen_id = ? AND id = ?");
    await changeReferences(env, kitchenId, previous.bind(kitchenId, id),
      DB.prepare(`DELETE FROM ${table} WHERE kitchen_id = ? AND id = ?`).bind(kitchenId, id));
  }
  return json({ ok: true });
}

/** 仅由 index.ts 通过同源和会话校验后调用，厨房与操作人一律取自会话。 */
export async function handleCookingRequest(req: Request, url: URL, env: Env, user: SessionUser) {
  const { pathname, searchParams } = url;
  const { method } = req;
  try {
    if (pathname === "/api/cooking-media") {
      if (method === "POST") return await uploadMedia(req, env, user);
    } else if (pathname.startsWith("/api/cooking-media/")) {
      if (method === "GET") return await readMedia(env, user, pathname);
    } else if (method === "DELETE") {
      return await removeEntry(req, url, env, user);
    } else if (pathname === "/api/cooking-logs") {
      if (method === "GET") return await listLogs(env.DB, user, searchParams);
      if (method === "POST") return await createLog(env.DB, user, await readJson(req));
    } else if (pathname === "/api/dish-covers") {
      if (method === "GET") {
        const { results } = await env.DB.prepare(`
          SELECT dish_id AS dishId, media_id AS mediaId, updated_by AS updatedBy, updated_at AS updatedAt
            FROM dish_cover WHERE kitchen_id = ? ORDER BY dish_id
        `).bind(user.kitchenId).all();
        return json({ covers: results });
      }
      if (method === "PUT") return await putCover(env, user, await readJson(req));
    } else if (pathname === "/api/custom-recipes") {
      if (method === "GET") return await listRecipes(env.DB, user);
      if (method === "POST") return await saveRecipe(env, user, await readJson(req, 640 * 1024));
    }
    return json({ error: "不支持该方法" }, 405);
  } catch (error) {
    if (error instanceof RequestError) return json({ error: error.message }, error.status);
    throw error;
  }
}
