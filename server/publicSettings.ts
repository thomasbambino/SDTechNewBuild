// Server-side companion to GET /api/settings/public. Used by the HTML
// injector (htmlInject.ts) to bake the real settings into index.html on
// every page load so the browser never paints the hardcoded defaults first.
//
// A tiny in-process cache (5s TTL) avoids hammering the DB when a page load
// pulls down dozens of asset requests. Short enough that admin edits are
// visible almost immediately.

import { storage } from "./storage";

export interface PublicSettings {
  companyName: string;
  logoPath: string | null;
  primaryColor: string;
  theme: "light" | "dark";
  radius: number;
  siteTitle: string;
  siteDescription: string | null;
  favicon: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  contactAddress: string | null;
}

const TTL_MS = 5_000;
let cached: { at: number; value: PublicSettings } | null = null;

export async function getPublicSettings(): Promise<PublicSettings> {
  const now = Date.now();
  if (cached && now - cached.at < TTL_MS) return cached.value;
  const settings = await storage.getSettings().catch(() => undefined);
  const value: PublicSettings = {
    companyName: settings?.companyName ?? "SD Tech Pros",
    logoPath: settings?.logoPath ?? null,
    primaryColor: settings?.primaryColor ?? "hsl(222.2 47.4% 11.2%)",
    theme: (settings?.theme === "dark" ? "dark" : "light"),
    radius: settings?.radius ?? 0.5,
    siteTitle: settings?.siteTitle ?? "SD Tech Pros Client Portal",
    siteDescription: settings?.siteDescription ?? null,
    favicon: settings?.favicon ?? null,
    contactEmail: settings?.contactEmail ?? null,
    contactPhone: settings?.contactPhone ?? null,
    contactAddress: settings?.contactAddress ?? null,
  };
  cached = { at: now, value };
  return value;
}

export function invalidatePublicSettingsCache(): void {
  cached = null;
}
