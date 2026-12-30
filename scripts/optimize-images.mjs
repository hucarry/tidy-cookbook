/**
 * 把 public/images/dishes/*.png / *.jpg / *.jpeg 压成 800px 宽的 webp，
 * 并把原图移到仓库根 .raw-images/ 备份。
 *
 * 用法：node scripts/optimize-images.mjs
 * 依赖：cwebp（Windows、macOS、Linux 都可从 PATH 调用）
 *
 * 这里使用 Node 文件 API，避免生产构建依赖 bash、shopt、mv、du、ls 等
 * Unix 命令。已有的 optimize-images.sh 仍供 Unix 用户手动调用，构建入口
 * 统一走本脚本。
 */
import {
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const DIR = path.join(ROOT, "public", "images", "dishes");
const RAW = path.join(ROOT, ".raw-images");
const INPUT_EXTENSIONS = new Set([".png", ".jpg", ".jpeg"]);

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function imageFiles() {
  try {
    return readdirSync(DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile() && INPUT_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
      .map((entry) => path.join(DIR, entry.name));
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

const files = imageFiles();
mkdirSync(RAW, { recursive: true });

for (const file of files) {
  const id = path.basename(file, path.extname(file));
  const output = path.join(DIR, `${id}.webp`);
  const backup = path.join(RAW, path.basename(file));
  try {
    execFileSync("cwebp", ["-quiet", "-q", "82", "-resize", "800", "0", file, "-o", output], {
      stdio: "pipe",
      windowsHide: true,
    });
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error("未找到 cwebp，请先安装 WebP 工具并确保 cwebp 在 PATH 中");
    }
    throw new Error(`压缩 ${path.basename(file)} 失败：${error?.stderr?.toString().trim() || error.message}`);
  }

  // Windows 的 renameSync 不会覆盖已存在的目标文件，先移除旧备份以
  // 保持 Unix mv 的覆盖语义。
  rmSync(backup, { force: true });
  renameSync(file, backup);
  console.log(`✓ ${id}  ${formatBytes(statSync(output).size)}`);
}

let webpCount = 0;
let totalBytes = 0;
try {
  for (const entry of readdirSync(DIR, { withFileTypes: true })) {
    if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== ".webp") continue;
    webpCount += 1;
    totalBytes += statSync(path.join(DIR, entry.name)).size;
  }
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}

console.log(`\n总计：${webpCount} 张，${formatBytes(totalBytes)}`);
