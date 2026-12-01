import sharp from "sharp";
import type { UserImage } from "../runtime/types.js";
import { adaptedImageLimits, fitImageSize, imageWireDetail, patchCount, type ImageInputPolicy } from "./image-policy.js";

const mimeByFormat: Record<string, string> = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" };
export interface PreparedImage { url: string; detail: "high" | "original" | "auto"; width: number; height: number; sourceWidth: number; sourceHeight: number }

export async function describeImage(bytes: Buffer): Promise<{ width: number; height: number; mimeType: string } | undefined> {
  try {
    const meta = await sharp(bytes, { animated: false }).metadata();
    const height = meta.pageHeight ?? meta.height, swap = meta.orientation !== undefined && meta.orientation >= 5 && meta.orientation <= 8;
    if (!meta.width || !height || !mimeByFormat[meta.format]) return undefined;
    return { width: swap ? height : meta.width, height: swap ? meta.width : height, mimeType: mimeByFormat[meta.format]! };
  } catch { return undefined; }
}

/** Prepare request pixels only. Never rewrite the stored original or journal. */
export async function prepareImage(bytes: Buffer, image: UserImage, policy: ImageInputPolicy): Promise<PreparedImage> {
  if (policy.imagesSupported === false) throw new Error("The catalog indicates that this model does not support images. Select a model that supports images. Your original image and draft were kept.");
  const info = await describeImage(bytes);
  if (!info) throw new Error("This image cannot be sent to the model. Use a valid PNG, JPEG, WebP, or GIF. The original was kept.");
  const meta = await sharp(bytes, { animated: false }).metadata();
  const detail = imageWireDetail(image, policy);
  if (image.sendOriginal) {
    if ((meta.pages ?? 1) > 1) throw new Error("The model cannot receive this animated original directly. Select the adapted first frame. The original was kept.");
    const serverSizing = detail === "original" || (detail === "auto" && policy.auto === "original") ? policy.original : policy.high;
    const serverSize = fitImageSize(info.width, info.height, serverSizing);
    if (policy.tokenization === "patch" && patchCount(serverSize.width, serverSize.height) > 30000) throw new Error("The original exceeds the model's limit for one image. Send an adapted copy. The original was kept.");
    await sharp(bytes, { animated: false }).stats();
    return { url: `data:${info.mimeType};base64,${bytes.toString("base64")}`, detail, width: info.width, height: info.height, sourceWidth: info.width, sourceHeight: info.height };
  }
  const size = fitImageSize(info.width, info.height, adaptedImageLimits(policy));
  const needsOrientation = meta.orientation !== undefined && meta.orientation !== 1;
  const needsStaticFrame = (meta.pages ?? 1) > 1;
  if (!needsOrientation && !needsStaticFrame && size.width === info.width && size.height === info.height) {
    await sharp(bytes, { animated: false }).stats();
    return { url: `data:${info.mimeType};base64,${bytes.toString("base64")}`, detail, ...size, sourceWidth: info.width, sourceHeight: info.height };
  }
  let pipeline = sharp(bytes, { animated: false }).rotate().resize(size.width, size.height, { fit: "fill", withoutEnlargement: true });
  const jpeg = info.mimeType === "image/jpeg";
  pipeline = jpeg ? pipeline.jpeg({ quality: 90 }) : pipeline.png();
  const result = await pipeline.toBuffer({ resolveWithObject: true });
  return { url: `data:${jpeg ? "image/jpeg" : "image/png"};base64,${result.data.toString("base64")}`, detail,
    width: result.info.width, height: result.info.height, sourceWidth: info.width, sourceHeight: info.height };
}
