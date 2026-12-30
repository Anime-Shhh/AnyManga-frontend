# Image delivery and chapter 1203 performance

Chapter metadata and provider fallback stay in the Go backend on the home PC.
On a Vercel image cache miss, Next.js sends an authenticated **HEAD /image** request
to Go. Go validates the URL and charges the existing 600/minute per-client image
token bucket, returning 204 without fetching any image bytes. Next.js then fetches
from the provider itself. Image bytes follow **provider -> Vercel -> browser**.
A CDN cache hit can be served without contacting the PC at all. MangaRead's already
verified direct images continue to follow **provider -> browser**, with a proxy
fallback. Other providers did not pass the direct browser embedding checks.

The existing `/api/manga/image?url=...` contract is preserved. Visible images and
preloads use one resolver that requests `format=webp`, with one retry at the raw
image URL if conversion fails. Metadata still contains the original URL strings.
WebP conversion preserves aspect ratio, never enlarges, and limits width to 1600
pixels at quality 88. This supports roughly 2x the reader's 768-pixel desktop width.
Animated GIFs remain raw. PDF generation retains its separate original-image Go
path. No new image provider or arbitrary proxy destination is accepted.

The first chapter image loads before later page images are mounted. This prevents
several multi-megabyte images from competing with the first page. After the first
load, browser lazy loading, metadata warming, cached Previous/Next, Save-Data and
near-end prefetch of exactly three next-chapter images continue to apply.

## Measured starting point

The reported One Piece chapter 1203 used MangaPill, with 12 images. Metadata took
about 0.57 seconds. Its first PNG was 1644x2400 and 6,682,349 bytes. In a fresh
browser, its transfer took about 43 seconds while four other page images competed
for bandwidth. These image responses were Vercel cache hits: this particular
slowdown was not the PC's upload connection. A standalone cached Vercel transfer
took 8.35 seconds; the same provider image downloaded directly with the required
server Referer in 0.47 seconds. Direct browser embedding with no-referrer failed.

A local 1600-pixel WebP experiment produced 1,081,450 bytes, approximately 84%
smaller, in 298 ms. The staged production Vercel endpoint returned that same 1,081,450-byte WebP
in 1.87 seconds on a cache miss (authorization 106 ms, source headers 56 ms).
Representative MangaDex, MangaRead and WeebCentral WebP requests also returned
200. Production timings vary; compare complete image load events,
not just naturalWidth becoming nonzero (which happens before the body finishes).

## Security and resources

The Vercel image fetcher repeats the exact host/path allowlist, permits only HTTPS,
rejects credentials, nonstandard ports and fragments, and validates every redirect
(maximum three). DNS results must all be public unicast addresses. Connections are
pinned to a validated address while TLS certificate verification and Host retain
the original provider hostname. No browser cookies, credentials or API keys are
forwarded to providers. Only required provider Referers and the application UA are
set. Redirects never inherit browser authentication.

Supported content is sniffed as PNG/JPEG/WebP/GIF, with dimensions read from a
bounded 64 KiB header. Limits: 12 MiB source/output, 60 million pixels, eight active
image streams per function instance with at most 32 queued requests, two active native encoders, bounded encoder
cache, 25-second source/encoding deadline, five-second authorization deadline.
Backpressure and cancellation propagate to provider requests and encoders. The
raw route streams immediately after header validation. WebP encoding can require
the complete source image before producing output; input, decoding and output
remain bounded. MangaDex At-Home delivery reports run after response completion.

The browser and Vercel cache successful images for an hour; errors are not cached.
`X-AnyManga-Image-Delivery` identifies `vercel-webp` or `vercel-stream`. `Server-Timing`
reports authorization and source-header time. Vercel now pays the image fetch,
encoding and transfer costs; home bandwidth is used for small authorization and
metadata requests. Existing per-client quotas apply to cache misses; browser/CDN
hits are served from cache without spending PC resources.

Deploy the Go HEAD authorization endpoint before this frontend. Roll back frontend
first if reverting to a backend that lacks HEAD /image. No Windows restart is
needed. Existing server-only origin/key variables are reused.
