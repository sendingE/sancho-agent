export function safeWebUrl(value: string, base?: string): string | undefined {
  if (/[\u0000-\u0020\u007f]/.test(value) || value.length > 8192) return undefined;
  try {
    const url = new URL(value, base);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return undefined;
    if (base !== undefined && url.href.length > 8192) return undefined;
    return url.href;
  } catch { return undefined; }
}
