/** 只上传从像素重绘的三张新图。原文件、文件名和 EXIF（包括定位）不进表单。 */
export const PHOTO_SIZES = [224, 512, 800] as const;
export type PhotoSize = (typeof PHOTO_SIZES)[number];
export type CookingPhoto = Record<PhotoSize, Blob>;

const MAX_BYTES = { 224: 256 * 1024, 512: 512 * 1024, 800: 1024 * 1024 };
const WEBP = "image/webp";
const UNSUPPORTED = "当前浏览器不能生成 WebP，请换用新版浏览器，或先保存文字记录";

type Decoded = {
  source: ImageBitmap | HTMLImageElement;
  width: number;
  height: number;
  release: () => void;
};

async function decode(file: Blob): Promise<Decoded> {
  if (typeof createImageBitmap === "function") {
    try {
      const image = await createImageBitmap(file, { imageOrientation: "from-image" });
      return { source: image, width: image.width, height: image.height, release: () => image.close() };
    } catch {
      // 部分手机能通过 img 解码相机照片，但不支持 ImageBitmap 或其方向参数。
    }
  }
  const image = new Image();
  const url = URL.createObjectURL(file);
  const release = () => URL.revokeObjectURL(url);
  try {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("读不到这张照片，请换一张 JPEG、PNG 或 WebP 图片"));
      image.src = url;
    });
    return { source: image, width: image.naturalWidth, height: image.naturalHeight, release };
  } catch (error) {
    release();
    throw error;
  }
}

async function encode(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  if (typeof canvas.toBlob === "function") {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, WEBP, quality));
    // 不支持 WebP 编码的浏览器会悄悄返回 PNG。不能改后缀冒充 WebP。
    if (!blob?.size || blob.type !== WEBP) throw new Error(UNSUPPORTED);
    return blob;
  }
  const url = canvas.toDataURL(WEBP, quality);
  const prefix = "data:image/webp;base64,";
  if (!url.startsWith(prefix)) throw new Error(UNSUPPORTED);
  return new Blob([Uint8Array.from(atob(url.slice(prefix.length)), (c) => c.charCodeAt(0))], { type: WEBP });
}

export function validateCookingPhoto(photo: CookingPhoto) {
  for (const size of PHOTO_SIZES) {
    const blob = photo[size];
    if (!blob?.size || blob.type !== WEBP) throw new Error("照片压缩不完整，请重新选择");
    if (blob.size > MAX_BYTES[size]) throw new Error("压缩后照片仍然过大，请裁剪后重试");
  }
}

/** 保留宽高比，不放大小图。串行复用一张小画布，避免在手机上同时分配多张原图大小的画布。 */
export async function compressCookingImage(file: Blob): Promise<CookingPhoto> {
  if (!file.size || !/^image\/(jpeg|png|webp|heic|heif|avif|gif)$/i.test(file.type)) {
    throw new Error("请选择有效的照片");
  }
  if (file.size > 25 * 1024 * 1024) throw new Error("照片不能超过 25 MB，请裁剪后重试");
  if (typeof document === "undefined") throw new Error(UNSUPPORTED);
  const canvas = document.createElement("canvas");
  const image = await decode(file);
  try {
    const { width, height, source } = image;
    if (!width || !height || width * height > 64_000_000) throw new Error("照片尺寸异常，请裁剪后重试");
    const photo = {} as CookingPhoto;
    for (const size of PHOTO_SIZES) {
      const scale = Math.min(1, size / Math.max(width, height));
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error(UNSUPPORTED);
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.85, 0.72, 0.56]) {
        photo[size] = await encode(canvas, quality);
        if (photo[size].size <= MAX_BYTES[size]) break;
      }
    }
    validateCookingPhoto(photo);
    return photo;
  } finally {
    image.release();
    canvas.width = canvas.height = 0;
  }
}
