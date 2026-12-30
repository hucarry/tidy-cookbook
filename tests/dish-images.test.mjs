import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import sharp from "sharp";
import manifest from "../src/data/images.generated.json" with { type: "json" };

const dir = new URL("../public/images/dishes/", import.meta.url);
const sizes = {
  thumb: [224, 168],
  card: [512, 384],
  detail: [800, 600],
};

test("每张原图都有两档更小的 WebP，清单中的地址和版本与文件内容一致", async () => {
  const ids = readdirSync(dir).filter((name) => /^\d+\.webp$/.test(name))
    .map((name) => name.split(".")[0]);
  assert.ok(ids.length > 0);
  assert.deepEqual(Object.keys(manifest).sort(), ids.sort());

  for (const id of ids) {
    const bytes = {};
    for (const [variant, size] of Object.entries(sizes)) {
      const path = variant === "detail" ? `${id}.webp` : `${variant}/${id}.webp`;
      const data = readFileSync(new URL(path, dir));
      const hash = createHash("sha256").update(data).digest("hex").slice(0, 12);
      assert.equal(manifest[id][variant], `/images/dishes/${path}?v=${hash}`);
      const { format, width, height } = await sharp(data).metadata();
      assert.equal(format, "webp", path);
      assert.deepEqual([width, height], size, path);
      bytes[variant] = data.length;
    }
    assert.ok(bytes.thumb < bytes.card && bytes.card < bytes.detail, id);
  }
});
