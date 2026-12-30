/**
 * 从详情原图生成列表和抽菜卡片用的 WebP，清单只收录有配图的菜。
 * /images/* 缓存一年，保留数字文件名，按各档实际内容生成独立版本号。
 *
 * 用法: node scripts/build-image-manifest.mjs
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import sharp from "sharp";

const dir = new URL("../public/images/dishes/", import.meta.url);
const manifest = {};
const bytes = { detail: 0, thumb: 0, card: 0 };

function imageUrl(path, data) {
  const version = createHash("sha256").update(data).digest("hex").slice(0, 12);
  return `/images/dishes/${path}?v=${version}`;
}

function writeIfChanged(file, data) {
  if (existsSync(file) && readFileSync(file).equals(data)) return;
  writeFileSync(file, data);
}

async function thumbnail(source, name, variant, width) {
  const path = `${variant}/${name}`;
  const data = await sharp(source)
    .resize({ width, withoutEnlargement: true })
    .webp({ quality: 75 })
    .toBuffer();
  writeIfChanged(new URL(path, dir), data);
  bytes[variant] += data.length;
  return imageUrl(path, data);
}

mkdirSync(new URL("thumb/", dir), { recursive: true });
mkdirSync(new URL("card/", dir), { recursive: true });
for (const entry of readdirSync(dir, { withFileTypes: true })) {
  const name = entry.name;
  if (!entry.isFile() || !/^\d+\.webp$/.test(name)) continue;
  const source = readFileSync(new URL(name, dir));
  bytes.detail += source.length;
  manifest[name.split(".")[0]] = {
    thumb: await thumbnail(source, name, "thumb", 224),
    card: await thumbnail(source, name, "card", 512),
    detail: imageUrl(name, source),
  };
}

writeIfChanged(
  new URL("../src/data/images.generated.json", import.meta.url),
  Buffer.from(JSON.stringify(manifest, null, 2) + "\n"),
);
console.log(`✓ ${Object.keys(manifest).length} 张配图 → src/data/images.generated.json`);
console.log(`详情 ${bytes.detail} B，列表 ${bytes.thumb} B，抽菜卡片 ${bytes.card} B`);
