// Composes every piece of admin-configurable data that a client-facing page
// might need on first paint. The htmlInject layer embeds the output into
// <script>window.__initialData = {...}</script> so React Query's cache can
// be seeded before any component renders — no flash of defaults, ever.
//
// Keep the payload small: only queries whose result *visibly* changes what
// the user sees on first paint belong here. User-specific data (projects,
// invoices) stays on the normal fetch-after-mount path and is skeletoned.

import { storage } from "./storage";
import { getPublicSettings, invalidatePublicSettingsCache, type PublicSettings } from "./publicSettings";

export interface SeededQuery {
  // React Query uses array query keys; we store as arrays and match exactly.
  key: unknown[];
  data: unknown;
}

export interface InitialData {
  // Legacy — the bootstrap script in index.html still reads this to apply
  // theme / favicon / title / primary color before React mounts.
  publicSettings: PublicSettings;
  // Every query we want pre-seeded, in the shape the client expects.
  queries: SeededQuery[];
}

const TTL_MS = 5_000;
// Cache keyed by URL path so per-slug custom pages get their own entry.
const cache = new Map<string, { at: number; value: InitialData }>();

export function invalidateInitialDataCache(): void {
  cache.clear();
  invalidatePublicSettingsCache();
}

/**
 * Build the initial-data payload for a given request URL. The URL matters
 * because custom pages (/pages/:slug) need that slug's content included.
 * All other content is identical across requests.
 */
export async function getInitialData(url: string): Promise<InitialData> {
  const key = cacheKeyFor(url);
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.value;

  const value = await buildInitialData(url);
  cache.set(key, { at: now, value });
  return value;
}

function cacheKeyFor(url: string): string {
  // Only the pathname matters for what content a page needs; drop querystring.
  const path = url.split("?")[0];
  // Custom pages are the only URL-dependent entry. Everything else shares
  // the same payload, so bucket all non-custom paths under one key.
  const m = path.match(/^\/pages\/([^/]+)/);
  return m ? `page:${m[1]}` : "default";
}

async function buildInitialData(url: string): Promise<InitialData> {
  const publicSettings = await getPublicSettings();

  const queries: SeededQuery[] = [];

  // Public settings — used by every page in the app.
  queries.push({ key: ["/api/settings/public"], data: publicSettings });

  // Site strings — the t(key) hook feeds every label, heading, and button
  // text on client pages. Easily the biggest source of flash.
  try {
    const rows = await storage.getAllSiteStrings();
    const dict: Record<string, string> = {};
    for (const row of rows) dict[row.key] = row.value;
    queries.push({ key: ["/api/site-strings"], data: dict });
  } catch (err) {
    console.error("[initialData] site-strings fetch failed", err);
  }

  // Marketing content sections, keyed by type. Served on the public home.
  const contentTypes = ["hero", "job", "service", "about", "testimonial"] as const;
  await Promise.all(contentTypes.map(async (type) => {
    try {
      const items = await storage.getContentByType(type);
      queries.push({ key: [`/api/content/${type}`], data: items });
    } catch (err) {
      console.error(`[initialData] content/${type} fetch failed`, err);
    }
  }));

  // Public case studies page.
  try {
    const items = await storage.getPublicMilestones(50);
    const studies = items.map(m => ({
      id: m.id,
      title: m.title,
      summary: m.publicSummary || m.notes || null,
      imagePaths: m.imagePaths,
      clientName: m.clientName,
      projectName: m.projectName,
      createdAt: m.createdAt,
    }));
    queries.push({ key: ["/api/case-studies"], data: studies });
  } catch (err) {
    console.error("[initialData] case-studies fetch failed", err);
  }

  // Custom page content — only when the request is actually for /pages/:slug.
  const pageMatch = url.split("?")[0].match(/^\/pages\/([^/]+)/);
  if (pageMatch) {
    const slug = pageMatch[1];
    try {
      const page = await storage.getCustomPageBySlug(slug);
      if (page) queries.push({ key: ["/api/pages", slug], data: page });
    } catch (err) {
      console.error(`[initialData] custom page ${slug} fetch failed`, err);
    }
  }

  return { publicSettings, queries };
}
