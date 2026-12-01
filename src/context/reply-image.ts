import { realpath } from "node:fs/promises";
import { basename, extname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readRegular } from "../storage/files.js";
import { subscriptionNetwork } from "../network/subscription-fetch.js";
import { safeWebUrl } from "../network/web-url.js";
import { resolveSanchoHome } from "../auth/store.js";

export interface ReplyImagePreview { url: string; mimeType: string; name: string; sourceHostname?: string }
const types: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".avif": "image/avif", ".svg": "image/svg+xml", ".bmp": "image/bmp", ".ico": "image/x-icon",
};

/** Reply previews are memory-only. Only an explicit save/drag writes to ClipStore. */
export async function readReplyImage(href: string, workspace: string, fetcher: typeof fetch = subscriptionNetwork.fetch, protectedHome = resolveSanchoHome()): Promise<ReplyImagePreview> {
  let bytes: Buffer, mimeType: string | undefined, name = "Reply image";
  let sourceHostname: string | undefined;
  if (/^data:/i.test(href)) {
    const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/]+={0,2})$/i.exec(href);
    if (!match) throw new Error("Could not read the embedded image data format.");
    mimeType = match[1]!; bytes = Buffer.from(match[2]!, "base64");
  } else if (/^https?:/i.test(href)) {
    const url = safeWebUrl(href);
    if (!url) throw new Error("The image URL is invalid.");
    const remote = await fetchRemoteImage(url, fetcher), response = remote.response;
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Could not load the image (HTTP ${response.status}).`); }
    const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    name = basename(new URL(remote.url).pathname) || name;
    sourceHostname = new URL(remote.url).hostname;
    mimeType = contentType && /^image\/[a-z0-9.+-]+$/i.test(contentType) ? contentType : types[extname(name).toLowerCase()];
    if (!mimeType) { await response.body?.cancel(); throw new Error("The response has no recognized image format."); }
    bytes = Buffer.from(await response.arrayBuffer());
  } else {
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith("file:")) throw new Error("This image URL cannot be read from the local machine.");
    const requested = href.startsWith("file:") ? fileURLToPath(href) : decodeURIComponent(href);
    const root = await realpath(workspace);
    const selectedRoot = resolve(workspace), selectedPath = resolve(selectedRoot, requested);
    // macOS /var and /tmp can alias the selected root; links beneath it stay forbidden.
    const path = selectedPath === selectedRoot || selectedPath.startsWith(selectedRoot + sep)
      ? resolve(root, relative(selectedRoot, selectedPath)) : selectedPath;
    const control = await realpath(protectedHome).catch(() => resolve(protectedHome));
    if (path === control || path.startsWith(control + "/")) throw new Error("Read internal Sancho assets through a managed reference.");
    mimeType = types[extname(path).toLowerCase()];
    if (!mimeType) throw new Error("This local file has no recognized image format.");
    // Reuse the existing selected-root, regular-file and link checks.
    bytes = await readRegular(root, path); name = basename(path);
  }
  if (!bytes.length) throw new Error("The image content is empty.");
  return { url: `data:${mimeType};base64,${bytes.toString("base64")}`, mimeType, name, ...(sourceHostname ? { sourceHostname } : {}) };
}

/** Match fetch's existing 20-hop limit and SubscriptionNetwork's 15s header
 * deadline across the entire chain. Each hop reuses proxy routing and receives
 * the same URL validation before any network request, without account headers.
 */
async function fetchRemoteImage(initial: string, fetcher: typeof fetch): Promise<{ response: Response; url: string }> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new DOMException("Connection timed out", "TimeoutError")), 15_000);
  timer.unref();
  try {
    let url = initial;
    for (let redirects = 0; ; redirects++) {
      const response = await fetcher(url, { redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer", signal: deadline.signal });
      const location = [301, 302, 303, 307, 308].includes(response.status) ? response.headers.get("location") : null;
      if (location === null) return { response, url };
      await response.body?.cancel();
      if (redirects === 20) throw new Error("The image exceeded 20 redirects. No further request was sent.");
      const next = safeWebUrl(location, url);
      if (!next) throw new Error("The image redirected to an invalid URL. That target was not requested.");
      url = next;
    }
  } finally {
    // As before, only headers are timed. A valid image body may take longer.
    clearTimeout(timer);
  }
}
