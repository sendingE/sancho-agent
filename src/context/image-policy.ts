/** Vision input budgeting, separate from base64 transport bytes and image-generation pricing.
 * Rules checked against OpenAI Images and vision on 2026-11-17. Unknown models
 * use an explicitly estimated patch policy; real usage anchors replace it later. */
export interface ImageSizing { maxDimension: number; maxPatches?: number }
export interface ImageInputPolicy {
  source: "documented" | "estimated";
  tokenization: "patch" | "tile";
  multiplier: number;
  high: ImageSizing;
  original: ImageSizing;
  auto: "high" | "original";
  originalSupported: boolean;
  imagesSupported?: boolean;
  baseTokens?: number;
  tileTokens?: number;
}
export interface ImageCapabilities { inputModalities?: string[]; supportsImageDetailOriginal?: boolean }
export interface BudgetImage { width?: number; height?: number; sendOriginal?: boolean }

export function imagePolicyForModel(model: string, capabilities: ImageCapabilities = {}): ImageInputPolicy {
  const id = model.replace(/-\d{4}-\d{2}-\d{2}$/, "");
  const high = { maxDimension: 2048, maxPatches: 2500 }, original = { maxDimension: 6000, maxPatches: 10000 };
  let policy: ImageInputPolicy = { source: "estimated", tokenization: "patch", multiplier: 2.5, high,
    original: { maxDimension: 65535 }, auto: "high", originalSupported: false };
  if (["gpt-6-astra", "gpt-5.6", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"].includes(id)) {
    policy = { source: "documented", tokenization: "patch", multiplier: 1.2,
      high: id === "gpt-6-astra" ? { maxDimension: 65535, maxPatches: 2500 } : high,
      original: { maxDimension: 65535 }, auto: "original", originalSupported: true };
  } else if (["gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano"].includes(id)) {
    policy = { source: "documented", tokenization: "patch", multiplier: 1.2, high, original,
      auto: id === "gpt-5.5" ? "original" : "high", originalSupported: true };
  } else if (["gpt-5.2", "gpt-4.1-mini"].includes(id)) {
    policy = { source: "documented", tokenization: "patch", multiplier: id === "gpt-4.1-mini" ? 1.62 : 1.2,
      high: { maxDimension: 2048, maxPatches: 6144 }, original: { maxDimension: 2048, maxPatches: 6144 }, auto: "high", originalSupported: false };
  } else if (["gpt-5.1", "gpt-4.1", "gpt-4o", "gpt-4o-mini"].includes(id)) {
    policy = { source: "documented", tokenization: "tile", multiplier: 1, high: { maxDimension: 2048 }, original: { maxDimension: 2048 }, auto: "high", originalSupported: false,
      baseTokens: id === "gpt-5.1" ? 70 : id === "gpt-4o-mini" ? 2833 : 85,
      tileTokens: id === "gpt-5.1" ? 140 : id === "gpt-4o-mini" ? 5667 : 170 };
  }
  if (capabilities.supportsImageDetailOriginal !== undefined) policy.originalSupported = capabilities.supportsImageDetailOriginal;
  if (capabilities.inputModalities) policy.imagesSupported = capabilities.inputModalities.includes("image");
  return policy;
}

export function patchCount(width: number, height: number): number { return Math.ceil(width / 32) * Math.ceil(height / 32); }

/** Integer pixels, aspect preserved, never enlarged. */
export function fitImageSize(width: number, height: number, limits: ImageSizing): { width: number; height: number } {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) throw new Error("Could not determine the image dimensions.");
  const initial = Math.min(1, limits.maxDimension / Math.max(width, height));
  const size = (scale: number) => ({ width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) });
  const candidate = size(initial);
  if (!limits.maxPatches || patchCount(candidate.width, candidate.height) <= limits.maxPatches) return candidate;
  let lower = 0, upper = initial;
  for (let i = 0; i < 52; i++) {
    const middle = (lower + upper) / 2, value = size(middle);
    if (patchCount(value.width, value.height) <= limits.maxPatches) lower = middle; else upper = middle;
  }
  return size(lower);
}

export function adaptedImageLimits(policy: ImageInputPolicy): ImageSizing {
  return { maxDimension: policy.high.maxDimension, maxPatches: Math.min(policy.high.maxPatches ?? 2500, 2500) };
}

export function imageWireDetail(image: BudgetImage, policy: ImageInputPolicy): "high" | "original" | "auto" {
  return image.sendOriginal ? policy.originalSupported ? "original" : "auto" : "high";
}

export function estimateImageTokens(image: BudgetImage, policy: ImageInputPolicy): number {
  const detail = imageWireDetail(image, policy);
  const sizing = detail === "original" || (detail === "auto" && policy.auto === "original") ? policy.original : policy.high;
  if (!image.width || !image.height) {
    if (policy.tokenization === "tile") return (policy.baseTokens ?? 85) + 8 * (policy.tileTokens ?? 170);
    return Math.ceil((image.sendOriginal ? sizing.maxPatches ?? 30000 : adaptedImageLimits(policy).maxPatches!) * policy.multiplier);
  }
  let size = image.sendOriginal ? { width: image.width, height: image.height } : fitImageSize(image.width, image.height, adaptedImageLimits(policy));
  size = fitImageSize(size.width, size.height, sizing);
  if (policy.tokenization === "tile") {
    const scale = Math.min(1, 768 / Math.min(size.width, size.height));
    size = { width: Math.max(1, Math.floor(size.width * scale)), height: Math.max(1, Math.floor(size.height * scale)) };
    return (policy.baseTokens ?? 85) + Math.ceil(size.width / 512) * Math.ceil(size.height / 512) * (policy.tileTokens ?? 170);
  }
  return Math.ceil(patchCount(size.width, size.height) * policy.multiplier);
}
