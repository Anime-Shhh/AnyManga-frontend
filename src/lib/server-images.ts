import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { checkServerIdentity } from "node:tls";
import { Readable, Transform } from "node:stream";
import type { IncomingMessage } from "node:http";
import ipaddr from "ipaddr.js";
import { imageSize } from "image-size";
import sharp from "sharp";

export const maxImageBytes = 12 * 1024 * 1024;
const maxPixels = 60_000_000;
const maxHeaderBytes = 64 * 1024;
const agent = "AnyManga/1.0 (+https://github.com/Anime-Shhh/AnyManga-Backend)";
export function allowedImageURL(address: string): URL | undefined {
  if (address.length > 2048) return;
  let u: URL;
  try { u = new URL(address); } catch { return; }
  if (u.protocol !== "https:" || u.username || u.password || u.hash || (u.port && u.port !== "443")) return;
  const paths: Record<string, string[]> = {
    "www.mangaread.org": ["/wp-content/uploads/"], "mangaread.org": ["/wp-content/uploads/"],
    "cdn.readdetectiveconan.com": ["/file/mangapill/", "/file/mangap/"],
    "scans-hot.planeptune.us": ["/manga/"], "temp.compsci88.com": ["/cover/"],
    "uploads.mangadex.org": ["/"],
  };
  if (paths[u.hostname]?.some(path => u.pathname.startsWith(path)) || (u.hostname.endsWith(".mangadex.network") && u.hostname !== ".mangadex.network")) return u;
}
export function publicImageIP(address: string) {
  try { return ipaddr.process(address).range() === "unicast"; } catch { return false; }
}
export function imageMime(data: Uint8Array): string | undefined {
  const b = Buffer.from(data);
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return "image/png";
  if (b.length >= 3 && b[0] === 255 && b[1] === 216 && b[2] === 255) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(b.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
}
function byteLimit(count?: (size: number) => void) {
  let size = 0;
  return new Transform({ transform(chunk: Buffer, _encoding, callback) {
    size += chunk.length; count?.(chunk.length);
    callback(size > maxImageBytes ? new Error("Image exceeds size limit") : null, chunk);
  } });
}
async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
 signal.throwIfAborted();
 return new Promise((resolve, reject) => {
  const abort = () => reject(signal.reason ?? new Error("Request cancelled"));
  signal.addEventListener("abort", abort, { once: true });
  work.then(value => { signal.removeEventListener("abort", abort); resolve(value); }, error => { signal.removeEventListener("abort", abort); reject(error); });
 });
}
let encoders = 0;
const encodingWaiters = new Set<() => void>();
async function encodingPermit(signal: AbortSignal) {
 while (encoders >= 2) await new Promise<void>((resolve, reject) => {
  const clean = () => { encodingWaiters.delete(ready); signal.removeEventListener("abort", aborted); };
  const ready = () => { clean(); resolve(); };
  const aborted = () => { clean(); reject(signal.reason ?? new Error("Encoding cancelled")); };
  signal.throwIfAborted(); encodingWaiters.add(ready); signal.addEventListener("abort", aborted, { once: true });
 });
 signal.throwIfAborted(); encoders++;
 return () => { encoders--; encodingWaiters.values().next().value?.(); };
}
sharp.cache({ memory: 32, files: 0, items: 32 });
sharp.concurrency(1);

export async function openImage(u: URL, signal: AbortSignal, redirects = 0, transport = { lookup, request: httpsRequest }): Promise<IncomingMessage> {
  if (!allowedImageURL(u.href)) throw new Error("Invalid image destination");
  const addresses = await abortable(transport.lookup(u.hostname, { all: true }), signal);
  signal.throwIfAborted();
  if (!addresses.length || addresses.some(a => !publicImageIP(a.address))) throw new Error("Non-public image destination");
  // Pin this connection to validated DNS; retain the original TLS identity and Host.
  const selected = addresses.find(a => a.family === 4) ?? addresses[0];
  const headers: Record<string, string> = { Host: u.host, "User-Agent": agent, "Accept-Encoding": "identity" };
  if (u.hostname === "cdn.readdetectiveconan.com") headers.Referer = "https://mangapill.com/";
  if (u.hostname === "scans-hot.planeptune.us") headers.Referer = "https://weebcentral.com/";
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = transport.request({ hostname: selected.address, family: selected.family, port: 443,
      servername: u.hostname, checkServerIdentity: (_name, cert) => checkServerIdentity(u.hostname, cert),
      path: u.pathname + u.search, headers, signal, agent: false, method: "GET" }, resolve);
    request.on("error", reject); request.end();
  });
  if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400) {
    response.destroy();
    if (redirects >= 3 || !response.headers.location) throw new Error("Invalid image redirect");
    return openImage(new URL(response.headers.location, u), signal, redirects + 1, transport);
  }
  return response;
}
let activeImages = 0;
const imageWaiters = new Set<() => void>();
async function imagePermit(signal: AbortSignal) {
 if (imageWaiters.size >= 32) throw new Error("Image delivery is busy");
 while (activeImages >= 8) await new Promise<void>((resolve, reject) => {
  const clean = () => { imageWaiters.delete(ready); signal.removeEventListener("abort", aborted); };
  const ready = () => { clean(); resolve(); };
  const aborted = () => { clean(); reject(signal.reason ?? new Error("Image cancelled")); };
  signal.throwIfAborted(); imageWaiters.add(ready); signal.addEventListener("abort", aborted, { once: true });
 });
 signal.throwIfAborted(); activeImages++;
 return () => { activeImages--; imageWaiters.values().next().value?.(); };
}

// `open` is injectable for offline transport tests; production always uses openImage.
export async function streamImage(address: string, requestSignal: AbortSignal, optimize: boolean,
  open: typeof openImage = openImage) {
  const target = allowedImageURL(address);
  if (!target) throw new Error("Invalid image address");
  const cancel = new AbortController();
  const signal = AbortSignal.any([requestSignal, cancel.signal, AbortSignal.timeout(25_000)]);
  const releaseImage = await imagePermit(signal);
  let response: IncomingMessage | undefined;
  let input: Readable | undefined;
  let source: Readable | undefined;
  let output: Readable | undefined;
  let releaseEncoding: (() => void) | undefined;
  let released = false;
  let bytes = 0; const started = performance.now();
  let finish!: (value: { success: boolean; bytes: number; duration: number }) => void;
  const finished = new Promise<{ success: boolean; bytes: number; duration: number }>(resolve => { finish = resolve; });
  const cleanup = (success = false) => { if (released) return; released = true; releaseImage(); releaseEncoding?.(); finish({ success, bytes, duration: performance.now() - started }); cancel.abort(); response?.destroy(); input?.destroy(); source?.destroy(); output?.destroy(); };
  try {
    response = await open(target, signal);
    if (response.statusCode !== 200 || (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity")) throw new Error("Image provider unavailable");
    const length = Number(response.headers["content-length"]);
    if (response.headers["content-length"] && (!Number.isSafeInteger(length) || length < 1 || length > maxImageBytes)) throw new Error("Invalid image size");
    const iterator = response[Symbol.asyncIterator]();
    const chunks: Buffer[] = []; let prefixBytes = 0; let mime: string | undefined;
    while (prefixBytes < maxHeaderBytes) {
      const part = await iterator.next();
      if (part.done) throw new Error("Invalid image header");
      const chunk = Buffer.from(part.value); chunks.push(chunk); prefixBytes += chunk.length;
      const prefix = Buffer.concat(chunks);
      mime = imageMime(prefix);
      if (prefix.length >= 12 && !mime) throw new Error("Provider did not return a supported image");
      if (!mime) continue;
      try {
        const dimensions = imageSize(prefix.subarray(0, maxHeaderBytes));
        if (!dimensions.width || !dimensions.height || dimensions.width * dimensions.height > maxPixels) throw new RangeError("Invalid image dimensions");
        break;
      } catch (error) { if (error instanceof RangeError && error.message === "Invalid image dimensions") throw error; if (prefixBytes >= maxHeaderBytes) throw new Error("Image header exceeds limit"); continue; }
    }
    if (!mime) throw new Error("Invalid image type");
    const prefix = Buffer.concat(chunks);
    if (prefix.length > maxImageBytes) throw new Error("Image exceeds size limit");
    input = Readable.from((async function* () { yield prefix; for (;;) { const part = await iterator.next(); if (part.done) break; yield part.value; } })());
    source = input.pipe(byteLimit(size => { bytes += size; }));
    input.on("error", error => source?.destroy(error));
    // Bound both native decoder memory and output. Animated GIFs keep the raw stream.
    const transformed = optimize && mime !== "image/gif";
    if (transformed) {
      releaseEncoding = await encodingPermit(signal);
      const encoder = sharp({ limitInputPixels: maxPixels, failOn: "error", sequentialRead: true })
        .resize({ width: 1600, withoutEnlargement: true }).webp({ quality: 88, effort: 3 });
      const encoded = source.pipe(encoder);
      source.on("error", error => encoder.destroy(error));
      output = encoded.pipe(byteLimit()); encoded.on("error", error => output?.destroy(error));
    } else output = source;
    const reader = output[Symbol.asyncIterator]();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) { try { const part = await reader.next(); if (part.done) { controller.close(); cleanup(true); } else controller.enqueue(new Uint8Array(part.value)); } catch (error) { controller.error(error); cleanup(); } },
      cancel() { cleanup(); },
    });
    signal.addEventListener("abort", () => { output?.destroy(new Error("Image request cancelled")); response?.destroy(); }, { once: true });
    return { body, mime: transformed ? "image/webp" : mime, transformed, finished };
  } catch (error) { cleanup(); throw error; }
}
