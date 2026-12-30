const resolved = new Map<string, string>();
function remember(src: string, target: string) {
  resolved.set(src, target);
  while (resolved.size > 256) resolved.delete(resolved.keys().next().value!);
}
export function preferredImage(src: string) {
  if (!src.startsWith("/api/manga/image?")) return src;
  const url = new URL(src, "https://anymanga.invalid");
  url.searchParams.set("format", "webp");
  return url.pathname + url.search;
}
export function resolvedImage(src: string) { return resolved.get(src) ?? preferredImage(src); }
export function fallbackImage(src: string, fallback?: string) {
  const candidates = [...new Set([preferredImage(src), src, ...(fallback ? [preferredImage(fallback), fallback] : [])])];
  const current = resolvedImage(src);
  const index = candidates.indexOf(current);
  const next = index >= 0 ? candidates[index + 1] : undefined;
  if (next) remember(src, next);
  return next;
}
const warming = new Map<string, Promise<void>>();
export function preloadImage(src: string, fallback?: string): Promise<void> {
  const prior = warming.get(src); if (prior) return prior;
  const pending = new Promise<void>((resolve, reject) => {
    const image = new Image(); image.referrerPolicy = "no-referrer"; image.fetchPriority = "low";
    image.onload = () => resolve();
    image.onerror = () => { const next = fallbackImage(src, fallback); if (next) image.src = next; else reject(new Error("Image preload failed")); };
    image.src = resolvedImage(src);
  }).catch(() => { warming.delete(src); });
  warming.set(src, pending);
  while (warming.size > 72) warming.delete(warming.keys().next().value!);
  return pending;
}
