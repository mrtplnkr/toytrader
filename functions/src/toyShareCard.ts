import {onRequest} from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import {getApps, initializeApp} from "firebase-admin/app";
import {getFirestore} from "firebase-admin/firestore";
import {getStorage} from "firebase-admin/storage";

if (getApps().length === 0) {
  initializeApp();
}

const REGION = "europe-west1";
const APP_URL = "https://toystrader-a494f.web.app";

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// A keyword-rich, per-toy description/keywords pair - generated from the
// title rather than a field on the toy doc, so every toy (including ones
// listed before this existed) gets one automatically, with no new form
// field or backfill needed. Feeds <meta name="description">,
// <meta name="keywords"> (Google itself hasn't used the keywords tag for
// ranking since ~2009, kept for other/legacy crawlers, same as
// public/index.html's site-wide one) and og:description, so it's also
// what shows as the caption when a toy URL is shared on Facebook/etc.
function buildToyDescription(title: string): string {
  return `${title} - trade it for free on ToyTrader. Swap, exchange or give away ` +
    "kids' toys near you, no money involved, just toy for toy.";
}

function buildToyKeywords(title: string): string {
  return [
    title,
    "toy swap", "toy exchange", "kids toys", "trade toys for free",
    "second hand toys", "toy trader", "swap toys near me", "give away toys",
  ].join(", ");
}

interface ToyMetaFields {
  title: string;
  description: string;
  keywords: string;
  imageUrl: string;
  imageType?: string;
  imageWidth?: number;
  imageHeight?: number;
}

const DEFAULT_IMAGE = {
  imageUrl: `${APP_URL}/og-image.png`,
  imageType: "image/png",
  imageWidth: 1200,
  imageHeight: 630,
};

// Width/height read straight from the file's header bytes (PNG, JPEG,
// GIF, WebP) - no image library needed. Facebook processes an og:image
// asynchronously the first time it sees a URL, so without explicit
// og:image:width/height the *first* share of a link often renders with no
// picture at all; with them it can lay the card out immediately.
function readImageSize(buf: Buffer): {width: number, height: number} | undefined {
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return {width: buf.readUInt32BE(16), height: buf.readUInt32BE(20)};
  }
  if (buf.length >= 10 && buf.toString("ascii", 0, 3) === "GIF") {
    return {width: buf.readUInt16LE(6), height: buf.readUInt16LE(8)};
  }
  if (buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" &&
      buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8 ") {
      return {width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff};
    }
    if (chunk === "VP8L") {
      const b = buf.readUInt32LE(21);
      return {width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1};
    }
    if (chunk === "VP8X") {
      return {width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1};
    }
    return undefined;
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return undefined;
      const marker = buf[i + 1];
      // SOF0-SOF15, excluding DHT (C4), JPG (C8) and DAC (CC).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return {width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5)};
      }
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return undefined;
}

// Resolves everything a toy's share card needs from its Firestore doc -
// shared by both the /toy/{id} redirect page and /viewToy/{id}'s
// crawler branch, so the two can never drift out of sync with each other.
async function resolveToyMeta(toyId: string): Promise<ToyMetaFields | undefined> {
  const db = getFirestore();
  const toySnap = await db.collection("toys").doc(toyId).get();
  if (!toySnap.exists) return undefined;

  const toy = toySnap.data() ?? {};
  const title = String(toy.title ?? "A toy on ToyTrader");
  // The owner's own description (addNewToy.tsx, optional) wins when
  // present - it's more accurate than the generic title-derived one.
  const ownDescription = typeof toy.description === "string" ? toy.description.trim() : "";

  let image: Pick<ToyMetaFields, "imageUrl" | "imageType" | "imageWidth" | "imageHeight"> = DEFAULT_IMAGE;
  const fileName = toy.file as string | undefined;
  if (fileName) {
    try {
      const filePath = `projectFiles/${fileName}`;
      const bucket = getStorage().bucket();
      const file = bucket.file(filePath);
      const [metadata] = await file.getMetadata();
      const token = metadata.metadata?.firebaseStorageDownloadTokens?.toString().split(",")[0];
      if (token) {
        // Only the first 256KB - every format's size header lives near the
        // start (a JPEG's EXIF block, the usual thing in front of it, is
        // capped at 64KB), and a raw phone photo can be several MB.
        const [head] = await file.download({start: 0, end: 256 * 1024 - 1});
        const size = readImageSize(head);
        image = {
          imageUrl: `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/` +
            `${encodeURIComponent(filePath)}?alt=media&token=${token}`,
          imageType: typeof metadata.contentType === "string" ? metadata.contentType : undefined,
          imageWidth: size?.width,
          imageHeight: size?.height,
        };
      }
    } catch (err) {
      logger.warn("resolveToyMeta: couldn't resolve image, falling back to og-image.png", toyId, err);
    }
  }

  return {
    title,
    description: ownDescription || buildToyDescription(title),
    keywords: buildToyKeywords(title),
    ...image,
  };
}

// Every per-toy <head> tag: SEO, structured data, Open Graph and Twitter.
// Used both for /toy/{id}'s standalone redirect page and injected into the
// real app shell served at /viewToy/{id}.
function buildToyHeadTags(pageUrl: string, meta: ToyMetaFields): string {
  const safeTitle = escapeHtml(meta.title);
  const safeDescription = escapeHtml(meta.description);
  const safeKeywords = escapeHtml(meta.keywords);
  const safeImage = escapeHtml(meta.imageUrl);
  // schema.org/Product structured data for Google - deliberately no
  // `offers` block: there's no price (this is a free toy-for-toy trade,
  // not a sale), and asserting one just to satisfy Product's optional
  // offers field would be inaccurate. JSON.stringify doesn't escape "</"
  // though, so a toy description containing the literal text "</script>"
  // would otherwise prematurely close this tag once embedded in the HTML
  // below - the trailing .replace() guards against that.
  const jsonLd = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "Product",
    "name": meta.title,
    "description": meta.description,
    "image": meta.imageUrl,
    "url": pageUrl,
  }).replace(/<\//g, "<\\/");

  const imageExtras = [
    meta.imageType ? `<meta property="og:image:type" content="${escapeHtml(meta.imageType)}">` : "",
    meta.imageWidth ? `<meta property="og:image:width" content="${meta.imageWidth}">` : "",
    meta.imageHeight ? `<meta property="og:image:height" content="${meta.imageHeight}">` : "",
  ].filter(Boolean).join("\n");

  return `<title>${safeTitle} - ToyTrader</title>
<meta name="description" content="${safeDescription}">
<meta name="keywords" content="${safeKeywords}">
<meta name="robots" content="index, follow">
<link rel="canonical" href="${pageUrl}">
<script type="application/ld+json">${jsonLd}</script>
<meta property="og:type" content="website">
<meta property="og:site_name" content="ToyTrader">
<meta property="og:title" content="${safeTitle} on ToyTrader">
<meta property="og:description" content="${safeDescription}">
<meta property="og:url" content="${pageUrl}">
<meta property="og:image" content="${safeImage}">
<meta property="og:image:secure_url" content="${safeImage}">
${imageExtras}
<meta property="og:image:alt" content="${safeTitle}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${safeTitle} on ToyTrader">
<meta name="twitter:description" content="${safeDescription}">
<meta name="twitter:image" content="${safeImage}">`;
}

// /toy/{id}'s standalone page: the toy's tags plus a bounce (meta refresh +
// JS) into the real app at /viewToy/{id} for a browser. Crawlers read the
// <head> without following either.
function buildOgHtml(pageUrl: string, meta: ToyMetaFields, bodyLinkHref: string): string {
  const safeTitle = escapeHtml(meta.title);
  const safeHref = escapeHtml(bodyLinkHref);
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
${buildToyHeadTags(pageUrl, meta)}
<meta http-equiv="refresh" content="0; url=${safeHref}">
<script>location.replace(${JSON.stringify(bodyLinkHref)});</script>
</head>
<body>
<p>Taking you to <a href="${safeHref}">${safeTitle} on ToyTrader</a>...</p>
</body>
</html>`;
}

// Swaps the app shell's site-wide head tags (public/index.html: <title>,
// description, keywords, canonical, og:*, twitter:*) for the toy's own.
// Everything else in the shell (scripts, styles, manifest) is untouched.
function injectToyHead(appHtml: string, toyHead: string): string {
  const stripped = appHtml
    .replace(/<title>[\s\S]*?<\/title>/i, "")
    .replace(/<meta\s+(?:property="og:|name="twitter:|name="description"|name="keywords")[^>]*>/gi, "")
    .replace(/<link\s+rel="canonical"[^>]*>/gi, "");
  return stripped.replace(/<\/head>/i, `${toyHead}
</head>`);
}

/**
 * Serves a crawler-friendly HTML page for a single toy, with Open Graph
 * tags pointing at that toy's own title/image. The React SPA has no
 * server-side rendering, so it can only ever serve the one static set of
 * meta tags in public/index.html regardless of route - Facebook/etc. would
 * see the generic ToyTrader card for every toy. Routed here via the
 * Hosting rewrite on /toy/** (firebase.json), ahead of the SPA catch-all -
 * note this means /toy/** itself can never be a client-side route. Kept
 * around as a redirect-only legacy path (anything that still links to
 * /toy/{id} keeps working) - the canonical, actually-shared URL is now
 * /viewToy/{id} (see viewToyPage below and item.tsx's share button), which
 * serves real per-toy meta tags to crawlers too, instead of needing a
 * bounce. Real visitors here get bounced into the actual app (meta refresh
 * + JS redirect); crawlers read the raw HTML's <head> without following
 * either. Must stay fully public (no auth) - crawlers never sign in.
 */
export const toyShareCard = onRequest(
  {region: REGION},
  async (req, res) => {
    const toyId = decodeURIComponent(req.path.replace(/^\/toy\/?/, "").replace(/\/$/, ""));
    // /viewToy/:toyId (the client route) requires an id segment - a bare
    // /toy/ hit with nothing to redirect to falls back to the general
    // browse page instead of a dead link.
    if (!toyId) {
      res.redirect(302, `${APP_URL}/list`);
      return;
    }
    const redirectUrl = `${APP_URL}/viewToy/${encodeURIComponent(toyId)}`;

    try {
      const meta = await resolveToyMeta(toyId);
      if (!meta) {
        res.redirect(302, redirectUrl);
        return;
      }

      const pageUrl = `${APP_URL}/toy/${encodeURIComponent(toyId)}`;
      res.set("Content-Type", "text/html; charset=utf-8");
      res.status(200).send(buildOgHtml(pageUrl, meta, redirectUrl));
    } catch (err) {
      logger.error("toyShareCard failed", toyId, err);
      res.redirect(302, redirectUrl);
    }
  }
);

/**
 * The canonical per-toy URL - what item.tsx's share button links to, what
 * ends up in a real visitor's address bar, and so what they'd actually
 * paste/re-share themselves. Routed here via the Hosting rewrite on
 * /viewToy/** (firebase.json), ahead of the SPA catch-all.
 *
 * Every requester gets the same response: the real built app (Hosting's
 * own static index.html, so React Router mounts normally and renders
 * src/pages/toyView.tsx) with this toy's own title/description/image
 * swapped into its <head>. This used to branch on a crawler user-agent
 * list instead, but Meta alone fetches link previews under several UAs
 * (facebookexternalhit, meta-externalfetcher, in-app Messenger/Instagram
 * browsers...) and any one missing from the list silently got the generic
 * ToyTrader card - not branching at all means there's no list to fall
 * behind. Because the response no longer varies by requester, it's also
 * safe for Hosting's CDN to cache it briefly (purged on every deploy).
 * An unknown toy id, or a failed lookup, serves the unmodified shell, whose
 * own tags are the site-wide ToyTrader logo card.
 */
export const viewToyPage = onRequest(
  {region: REGION},
  async (req, res) => {
    const toyId = decodeURIComponent(req.path.replace(/^\/viewToy\/?/, "").replace(/\/$/, ""));

    const metaPromise = toyId ?
      resolveToyMeta(toyId).catch((err) => {
        logger.error("viewToyPage: failed resolving toy meta", toyId, err);
        return undefined;
      }) :
      Promise.resolve(undefined);

    let appHtml: string;
    try {
      const appRes = await fetch(`${APP_URL}/index.html`);
      if (!appRes.ok) throw new Error(`app shell HTTP ${appRes.status}`);
      appHtml = await appRes.text();
    } catch (err) {
      logger.error("viewToyPage: failed fetching app shell", toyId, err);
      res.redirect(302, `${APP_URL}/list`);
      return;
    }

    const meta = await metaPromise;
    const html = meta ?
      injectToyHead(appHtml, buildToyHeadTags(`${APP_URL}/viewToy/${encodeURIComponent(toyId)}`, meta)) :
      appHtml;

    res.set("Content-Type", "text/html; charset=utf-8");
    res.set("Cache-Control", "public, max-age=0, s-maxage=300");
    res.status(200).send(html);
  }
);
