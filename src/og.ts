// Open Graph share image and favicons for proposal pages.
//
// Share image: "like the hero without buttons and links, with the logo, the same image, and the same
// structure and look as the proposal". 1200x630 PNG, rendered on the server with Satori (layout to SVG, satori 0.15: newer releases need browser globals Workers lack)
// and resvg (SVG to PNG). It mirrors the page's nav lockup (Acme logo x customer wordmark) and
// split hero (PROPOSAL FOR kicker, company name, "Prepared by Acme, Inc." and date, cover image).
// No buttons, nav links or accept call to action.
//
// Caching: each render is stored as a proposal asset named og-<key>.png. The key hashes everything the
// image shows (company, date, cover, logo, and the stored version of any uploaded asset), so a new cover
// or logo gives a new key and a new og:image URL, and link preview caches pick up the change.
//
// Favicon: the official Acme mark (the blue icon from the brand logo, the same shape as
// example.com's own favicon), served as SVG, 16 and 32 px PNG, a multi-size favicon.ico and a 180 px
// apple-touch-icon on white.

import satori from "satori";
import { initWasm as initResvg, Resvg } from "@resvg/resvg-wasm";
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm";
import { BRAND_LOGO_DATA_URI } from "./brand-logo";

type Bytes = Uint8Array<ArrayBuffer>;

export const OG_WIDTH = 1200;
export const OG_HEIGHT = 630;
const OG_TEMPLATE_VERSION = "og-v2";

// Brand tokens from the proposal page :root.
const INK = "#1E2B36";
const BODY = "#434F5C";
const META = "#5F7482";
const SKY = "#2C98E3";
const NAV_LINE = "#EEF0F2";
const X_GREY = "#8E9EAC";

// The two paths of the Acme mark, taken from the brand logo (BRAND_LOGO_DATA_URI).
const PS_MARK_PATHS = `<path fill="#2C98E3" d="M19.7077513,6.41117003 C19.921012,6.29484288 20.1674942,6.14709085 20.3887923,6.02800712 L15.4023505,0.897483313 C14.5680619,0.0396394436 13.2043724,0.0396394436 12.3711554,0.897483313 L0.625743261,12.9828274 C-0.208545365,13.8406713 -0.208545365,15.2437643 0.625743261,16.1010568 L4.54159508,20.1306075 C4.74306748,19.865977 5.00026628,19.5478691 5.16423052,19.3251384 C5.33998304,19.0886249 5.54734958,18.8201352 5.72524542,18.5874809 C8.18524483,15.3600914 10.9083372,12.5544568 14.06063,10.0443263 C15.8749533,8.59988479 17.6946348,7.50332216 19.7077513,6.41117003"/><path fill="#2C98E3" d="M27.5264879,13.3726061 L21.7855962,7.46528152 C21.6264544,7.60421253 21.4474869,7.76685003 21.2851302,7.91405074 L21.4137296,7.77677367 C20.9630958,8.18254044 20.5188921,8.60264136 20.0875482,9.03101198 C17.2176382,11.8846109 14.8090786,15.25038 12.9379573,18.8576245 C11.956851,20.7502839 10.9800314,22.5999408 10.4104432,24.7462045 L10.3863308,24.7710136 C10.3252461,24.8327607 10.3525734,24.8867894 10.3214952,24.9794101 C10.2475506,25.1949737 10.1039479,25.4777975 9.98820846,25.7347096 L12.7498806,28.5756283 C13.5836334,29.4340235 14.9467871,29.4340235 15.7810757,28.5756283 L27.5264879,16.4908355 C28.3602407,15.6335429 28.3602407,14.23045 27.5264879,13.3726061"/>`;

// The mark spans x 0..28.15 and y 0..29.22. Pad to a square so it sits centered.
export const PS_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-0.6 -0.2 29.6 29.6">${PS_MARK_PATHS}</svg>`;
// Apple fills transparent icons with black, so the touch icon sits on white with breathing room.
const PS_TOUCH_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-6.4 -6 41.2 41.2"><rect x="-6.4" y="-6" width="41.2" height="41.2" fill="#ffffff"/>${PS_MARK_PATHS}</svg>`;

// Inter, the proposal's only typeface. Satori needs TTF/OTF/WOFF (not WOFF2), so the static weights are
// fetched once from Google Fonts and kept in the fonts table.
const INTER_TTF: Record<number, string> = {
  400: "https://fonts.gstatic.com/s/inter/v20/UcCO3FwrK3iLTeHuS_nVMrMxCp50SjIw2boKoduKmMEVuLyfMZg.ttf",
  600: "https://fonts.gstatic.com/s/inter/v20/UcCO3FwrK3iLTeHuS_nVMrMxCp50SjIw2boKoduKmMEVuGKYMZg.ttf",
  700: "https://fonts.gstatic.com/s/inter/v20/UcCO3FwrK3iLTeHuS_nVMrMxCp50SjIw2boKoduKmMEVuFuYMZg.ttf"
};

interface OgDb {
  prepare(query: string): { bind(...values: unknown[]): { first<T = Record<string, unknown>>(): Promise<T | null>; run(): Promise<unknown> } };
}
export interface OgEnv { DB: OgDb; APP_BASE_URL: string }

export interface OgSource {
  id: string;
  slug: string;
  company_name: string;
  fields: Record<string, unknown>;
}

let wasmReady: Promise<void> | null = null;
function ensureWasm(): Promise<void> {
  if (!wasmReady) {
    wasmReady = initResvg(resvgWasm as unknown as WebAssembly.Module)
      .catch((error) => { wasmReady = null; throw error; });
  }
  return wasmReady;
}

const fontCache = new Map<number, ArrayBuffer>();
async function interFont(env: OgEnv, weight: number): Promise<ArrayBuffer> {
  const hit = fontCache.get(weight);
  if (hit) return hit;
  const name = `inter-${weight}.ttf`;
  const row = await env.DB.prepare("SELECT bytes_b64 FROM fonts WHERE name = ?").bind(name).first<{ bytes_b64: string }>();
  let buf: ArrayBuffer;
  if (row?.bytes_b64) {
    buf = b64ToBytes(row.bytes_b64).buffer as ArrayBuffer;
  } else {
    const res = await fetch(INTER_TTF[weight]);
    if (!res.ok) throw new Error(`font fetch failed ${res.status}`);
    buf = await res.arrayBuffer();
    await env.DB.prepare(
      `INSERT INTO fonts (name, bytes_b64, created_at) VALUES (?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET bytes_b64 = excluded.bytes_b64, created_at = excluded.created_at`
    ).bind(name, bytesToB64(new Uint8Array(buf)), new Date().toISOString()).run();
  }
  fontCache.set(weight, buf);
  return buf;
}

function b64ToBytes(b64: string): Bytes {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
function bytesToB64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
}

// What the share image shows, matching renderFullPageInner: customer_logo falls back to social_proof.prospect_logo,
// the cover is fields.hero_image (default hero.jpg), the date is fields.proposal_date.
function ogInputs(src: OgSource) {
  const sp = (src.fields.social_proof && typeof src.fields.social_proof === "object" ? src.fields.social_proof : {}) as Record<string, unknown>;
  return {
    company: src.company_name,
    date: str(src.fields.proposal_date),
    hero: str(src.fields.hero_image, "hero.jpg"),
    logo: str(src.fields.customer_logo, str(sp.prospect_logo))
  };
}

function fnv1a(value: string): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ value.length;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

async function assetStamp(env: OgEnv, slug: string, name: string): Promise<string> {
  if (!name || name.includes("://")) return "";
  const row = await env.DB.prepare("SELECT created_at, sha256 FROM proposal_assets WHERE slug = ? AND name = ?").bind(slug, name).first<{ created_at: string; sha256: string | null }>();
  return row ? `${row.sha256 || ""}@${row.created_at}` : "missing";
}

// Cache key for the current share image. Changes whenever anything the image shows changes.
export async function ogKey(env: OgEnv, src: OgSource): Promise<string> {
  const i = ogInputs(src);
  const stamps = [await assetStamp(env, src.slug, i.hero), await assetStamp(env, src.slug, i.logo)];
  return fnv1a(JSON.stringify([OG_TEMPLATE_VERSION, i.company, i.date, i.hero, i.logo, stamps]));
}

export function ogImageUrl(env: OgEnv, proposalId: string, key: string): string {
  return `${env.APP_BASE_URL}/og/${encodeURIComponent(proposalId)}/${key}.png`;
}

const ALLOWED_IMAGE_HOSTS = new Set(["images.example.com"]);

// Loads an image the page shows (uploaded asset name or https URL) as a data URI with its size.
async function loadImage(env: OgEnv, slug: string, ref: string, allowAnyHttps: boolean): Promise<{ uri: string; w: number; h: number } | null> {
  if (!ref) return null;
  let bytes: Bytes;
  let type: string;
  if (ref.includes("://")) {
    let url: URL;
    try { url = new URL(ref); } catch { return null; }
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if (!allowAnyHttps && !ALLOWED_IMAGE_HOSTS.has(url.hostname)) return null;
    const res = await fetch(url.toString(), { headers: { "user-agent": "AcmeProposalGenerator/1.0 (share image)" } });
    if (!res.ok) return null;
    type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    bytes = new Uint8Array(await res.arrayBuffer());
  } else {
    const row = await env.DB.prepare("SELECT content_type, bytes_b64 FROM proposal_assets WHERE slug = ? AND name = ?").bind(slug, ref).first<{ content_type: string; bytes_b64: string }>();
    if (!row) return null;
    type = (row.content_type || "").toLowerCase();
    bytes = b64ToBytes(row.bytes_b64);
  }
  const sniffed = sniff(bytes);
  if (sniffed) type = sniffed.type;
  if (type.includes("svg") || (!sniffed && /<svg[\s>]/i.test(new TextDecoder().decode(bytes.subarray(0, 4096))))) {
    const text = new TextDecoder().decode(bytes);
    const size = svgSize(text);
    if (!size) return null;
    return { uri: `data:image/svg+xml;base64,${bytesToB64(bytes)}`, w: size.w, h: size.h };
  }
  if (!sniffed) return null;
  return { uri: `data:${sniffed.type};base64,${bytesToB64(bytes)}`, w: sniffed.w, h: sniffed.h };
}

function sniff(b: Uint8Array): { type: string; w: number; h: number } | null {
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return { type: "image/png", w: dv.getUint32(16), h: dv.getUint32(20) };
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const marker = b[i + 1];
      const len = (b[i + 2] << 8) | b[i + 3];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { type: "image/jpeg", h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
      }
      i += 2 + len;
    }
  }
  return null;
}

function svgSize(text: string): { w: number; h: number } | null {
  const tag = text.match(/<svg\b[^>]*>/i)?.[0] || "";
  const vb = tag.match(/viewBox\s*=\s*["']\s*([-\d.eE]+)[\s,]+([-\d.eE]+)[\s,]+([\d.eE]+)[\s,]+([\d.eE]+)/i);
  if (vb) return { w: Number(vb[3]), h: Number(vb[4]) };
  const w = Number(tag.match(/\bwidth\s*=\s*["']([\d.]+)/i)?.[1]);
  const h = Number(tag.match(/\bheight\s*=\s*["']([\d.]+)/i)?.[1]);
  return w > 0 && h > 0 ? { w, h } : null;
}

type El = { type: string; props: Record<string, unknown> };
const el = (type: string, style: Record<string, unknown>, children?: unknown, extra: Record<string, unknown> = {}): El =>
  ({ type, props: { style, ...extra, ...(children === undefined ? {} : { children }) } });

// Title size: the page uses 96px Inter Bold. Long names step down so they fit the 520px text column.
// The title wraps only between words, and its longest word always fits on one line.
function titleSize(name: string): number {
  const est = (px: number) => name.length * px * 0.56;
  const longest = Math.max(1, ...name.split(/\s+/).map((w) => w.length));
  const wordFits = (px: number) => longest * px * 0.66 <= 520;
  for (const px of [96, 84, 72, 64, 56, 48, 42, 36]) if (est(px) <= 520 * 2 && wordFits(px) && (est(px) <= 520 || px <= 72)) return px;
  return 32;
}

export async function renderOgPng(env: OgEnv, src: OgSource): Promise<Bytes> {
  await ensureWasm();
  const i = ogInputs(src);
  const [regular, semibold, bold, hero, logo] = await Promise.all([
    interFont(env, 400), interFont(env, 600), interFont(env, 700),
    loadImage(env, src.slug, i.hero, false).catch(() => null),
    loadImage(env, src.slug, i.logo, true).catch(() => null)
  ]);

  const LOGO_H = 34;
  const logoEl = logo
    ? el("img", { height: LOGO_H, width: Math.min(230, Math.round((LOGO_H * logo.w) / logo.h)), objectFit: "contain" }, undefined, { src: logo.uri })
    : el("div", { fontSize: 24, fontWeight: 700, color: INK }, i.company);

  const nav = el("div", {
    display: "flex", alignItems: "center", height: 96, padding: "0 72px", borderBottom: `1px solid ${NAV_LINE}`, background: "#fff"
  }, [
    el("img", { width: 186, height: 32 }, undefined, { src: BRAND_LOGO_DATA_URI }),
    el("div", { fontSize: 26, color: X_GREY, margin: "0 18px", fontWeight: 400 }, "×"),
    logoEl
  ]);

  const size = titleSize(i.company);
  const subLines = ["Prepared by Acme, Inc.", ...(i.date ? [i.date] : [])];
  const text = el("div", { display: "flex", flexDirection: "column", width: 540, paddingRight: 24 }, [
    el("div", { display: "flex", alignItems: "center", fontSize: 16, letterSpacing: 2.6, fontWeight: 600, color: META, marginBottom: 22 }, [
      el("div", { width: 38, height: 2, background: SKY, marginRight: 16 }),
      "PROPOSAL FOR"
    ]),
    el("div", { fontSize: size, lineHeight: 1, fontWeight: 700, letterSpacing: -0.03 * size, color: INK, marginBottom: 30, wordBreak: "normal" }, i.company),
    el("div", { display: "flex", flexDirection: "column", fontSize: 25, lineHeight: 1.45, color: BODY, fontWeight: 400 }, subLines.map((t) => el("div", {}, t)))
  ]);

  const BOX_W = 500, BOX_H = 410;
  let media: El;
  if (hero) {
    const scale = Math.min(BOX_W / hero.w, BOX_H / hero.h);
    media = el("div", { display: "flex", width: BOX_W, height: BOX_H, alignItems: "center", justifyContent: "center" }, [
      el("img", { width: Math.round(hero.w * scale), height: Math.round(hero.h * scale), borderRadius: 4 }, undefined, { src: hero.uri })
    ]);
  } else {
    media = el("div", { display: "flex", width: BOX_W, height: BOX_H });
  }

  const body = el("div", { display: "flex", flex: 1, alignItems: "center", justifyContent: "space-between", padding: "0 72px" }, [text, media]);
  const root = el("div", { display: "flex", flexDirection: "column", width: OG_WIDTH, height: OG_HEIGHT, background: "#fff", fontFamily: "Inter" }, [nav, body]);

  const svg = await satori(root as never, {
    width: OG_WIDTH,
    height: OG_HEIGHT,
    fonts: [
      { name: "Inter", data: regular, weight: 400, style: "normal" },
      { name: "Inter", data: semibold, weight: 600, style: "normal" },
      { name: "Inter", data: bold, weight: 700, style: "normal" }
    ]
  });
  return new Resvg(svg, { fitTo: { mode: "width", value: OG_WIDTH }, background: "#ffffff" }).render().asPng() as Bytes;
}

// Returns the cached share image for the proposal's current state, rendering and storing it on a miss.
export async function ensureOgImage(env: OgEnv, src: OgSource): Promise<{ key: string; url: string; bytes: Bytes; cached: boolean }> {
  const key = await ogKey(env, src);
  const name = `og-${key}.png`;
  const row = await env.DB.prepare("SELECT bytes_b64 FROM proposal_assets WHERE slug = ? AND name = ?").bind(src.slug, name).first<{ bytes_b64: string }>();
  if (row?.bytes_b64) return { key, url: ogImageUrl(env, src.id, key), bytes: b64ToBytes(row.bytes_b64), cached: true };
  const png = await renderOgPng(env, src);
  const digest = await crypto.subtle.digest("SHA-256", png);
  const sha = [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, "0")).join("");
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO proposal_assets (id, proposal_id, slug, name, content_type, bytes_b64, width, height, sha256, created_at)
     VALUES (?, ?, ?, ?, 'image/png', ?, ?, ?, ?, ?)
     ON CONFLICT(slug, name) DO UPDATE SET bytes_b64 = excluded.bytes_b64, content_type = excluded.content_type,
       width = excluded.width, height = excluded.height, sha256 = excluded.sha256, created_at = excluded.created_at`
  ).bind(`ast_${crypto.randomUUID().replace(/-/g, "")}`, src.id, src.slug, name, bytesToB64(png), OG_WIDTH, OG_HEIGHT, sha, now).run();
  // Older share images for this proposal are no longer referenced.
  await env.DB.prepare("DELETE FROM proposal_assets WHERE slug = ? AND name LIKE 'og-%' AND name != ?").bind(src.slug, name).run();
  return { key, url: ogImageUrl(env, src.id, key), bytes: png, cached: false };
}

export function pngResponse(bytes: Bytes, maxAge: number): Response {
  return new Response(bytes, {
    status: 200,
    headers: {
      "content-type": "image/png",
      "cache-control": `public, max-age=${maxAge}`,
      "x-robots-tag": "noindex, nofollow",
      "x-content-type-options": "nosniff"
    }
  });
}

// ---- Favicons ----

let iconCache: Map<string, Bytes> | null = null;
async function iconPng(kind: "16" | "32" | "48" | "180"): Promise<Bytes> {
  if (!iconCache) iconCache = new Map();
  const hit = iconCache.get(kind);
  if (hit) return hit;
  await ensureWasm();
  const svg = kind === "180" ? PS_TOUCH_SVG : PS_FAVICON_SVG;
  const png = new Resvg(svg, { fitTo: { mode: "width", value: Number(kind) } }).render().asPng() as Bytes;
  iconCache.set(kind, png);
  return png;
}

// favicon.ico with 16, 32 and 48 px PNG entries (PNG-in-ICO, supported by every current browser).
async function faviconIco(): Promise<Bytes> {
  const sizes = [16, 32, 48] as const;
  const pngs = await Promise.all(sizes.map((n) => iconPng(String(n) as "16" | "32" | "48")));
  const headerLen = 6 + 16 * pngs.length;
  const total = headerLen + pngs.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, 0, true); dv.setUint16(2, 1, true); dv.setUint16(4, pngs.length, true);
  let offset = headerLen;
  pngs.forEach((p, idx) => {
    const e = 6 + idx * 16;
    out[e] = sizes[idx]; out[e + 1] = sizes[idx]; out[e + 2] = 0; out[e + 3] = 0;
    dv.setUint16(e + 4, 1, true); dv.setUint16(e + 6, 32, true);
    dv.setUint32(e + 8, p.length, true); dv.setUint32(e + 12, offset, true);
    out.set(p, offset); offset += p.length;
  });
  return out;
}

const ICON_HEADERS = { "cache-control": "public, max-age=604800", "x-content-type-options": "nosniff" };

export async function faviconResponse(path: string): Promise<Response | null> {
  switch (path) {
    case "/favicon.svg":
      return new Response(PS_FAVICON_SVG, { headers: { ...ICON_HEADERS, "content-type": "image/svg+xml" } });
    case "/favicon.ico":
      return new Response(await faviconIco(), { headers: { ...ICON_HEADERS, "content-type": "image/x-icon" } });
    case "/favicon-16x16.png":
      return new Response(await iconPng("16"), { headers: { ...ICON_HEADERS, "content-type": "image/png" } });
    case "/favicon-32x32.png":
      return new Response(await iconPng("32"), { headers: { ...ICON_HEADERS, "content-type": "image/png" } });
    case "/apple-touch-icon.png":
    case "/apple-touch-icon-precomposed.png":
      return new Response(await iconPng("180"), { headers: { ...ICON_HEADERS, "content-type": "image/png" } });
    default:
      return null;
  }
}

export const FAVICON_LINKS = `<link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/favicon-32x32.png" type="image/png" sizes="32x32"><link rel="icon" href="/favicon-16x16.png" type="image/png" sizes="16x16"><link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180">`;
