// Cache the /api/settings/public response in localStorage so a page refresh
// renders with the previous logo / company name / theme instantly, without
// a flash of the generic defaults. The inline bootstrap script in index.html
// reads the same key to set <html class="dark"> / document.title / favicon
// before React mounts.

import type { QueryClient } from "@tanstack/react-query";

const KEY = "publicSettings";
export const PUBLIC_SETTINGS_QUERY_KEY = "/api/settings/public";

export interface CachedPublicSettings {
  companyName?: string;
  logoPath?: string | null;
  favicon?: string | null;
  siteTitle?: string | null;
  theme?: "light" | "dark";
  primaryColor?: string;
  contactEmail?: string | null;
  contactPhone?: string | null;
  contactAddress?: string | null;
}

export function readCachedPublicSettings(): CachedPublicSettings | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

function writeCachedPublicSettings(value: CachedPublicSettings | undefined): void {
  if (typeof window === "undefined") return;
  try {
    if (!value) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(value));
  } catch {
    // quota exceeded / disabled — ignore
  }
}

/**
 * At startup: seed the React Query cache from the globals the server
 * injected into index.html, so EVERY admin-configurable piece of UI
 * (site strings, hero content, case studies, custom page bodies, settings)
 * has real data before its component ever renders.
 *
 * Priority for /api/settings/public specifically (because it also feeds
 * the localStorage fallback that's used by the inline bootstrap script):
 *   1. window.__publicSettings — fresh from server on every request.
 *   2. localStorage cache — fallback for degraded network conditions.
 *
 * Every other query in window.__initialData.queries is seeded directly.
 *
 * Also subscribes so any new /api/settings/public response gets mirrored
 * back into localStorage for the bootstrap script on subsequent loads.
 *
 * Called once from App.tsx *before* the React tree renders.
 */
export function syncPublicSettingsCache(queryClient: QueryClient): void {
  const fromServerSettings = typeof window !== "undefined"
    ? (window as any).__publicSettings as CachedPublicSettings | undefined
    : undefined;
  const initialData = typeof window !== "undefined"
    ? (window as any).__initialData as { queries?: Array<{ key: unknown[]; data: unknown }> } | undefined
    : undefined;

  // Seed public settings (with localStorage fallback).
  const settingsSeed = fromServerSettings || readCachedPublicSettings();
  if (settingsSeed) {
    queryClient.setQueryData([PUBLIC_SETTINGS_QUERY_KEY], settingsSeed);
    if (fromServerSettings) writeCachedPublicSettings(fromServerSettings);
  }

  // Seed every other injected query. The server already included settings
  // in this list, but setQueryData is idempotent so the duplicate is fine.
  if (initialData?.queries) {
    for (const q of initialData.queries) {
      if (!Array.isArray(q.key) || q.key.length === 0) continue;
      queryClient.setQueryData(q.key, q.data);
    }
  }

  // Keep the localStorage mirror of /api/settings/public fresh.
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "updated") return;
    const key = event.query.queryKey?.[0];
    if (key !== PUBLIC_SETTINGS_QUERY_KEY) return;
    const data = event.query.state.data as CachedPublicSettings | undefined;
    if (data && typeof data === "object") writeCachedPublicSettings(data);
  });
}
