// Rewrites index.html on every page response so the shell the browser
// receives already contains the real title, favicon, and a
// `window.__publicSettings` global. The client-side bootstrap in
// index.html reads that global, applies logo/companyName/colors via
// CSS vars, and seeds the React Query cache — eliminating the flash of
// default branding that otherwise appears before /api/settings/public
// resolves.

import type { PublicSettings } from "./publicSettings";

// Serializes a JSON blob safely for inline-script embedding. The one
// dangerous character in a well-formed JSON string is `<` (specifically
// `</script>` ending the tag early) — we escape any `<` just to be safe.
function safeJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

export function injectPublicSettings(html: string, settings: PublicSettings): string {
  const payload = safeJson(settings);

  // 1) Replace <title> contents with the configured siteTitle.
  html = html.replace(
    /<title>[^<]*<\/title>/i,
    `<title>${escapeHtml(settings.siteTitle)}</title>`
  );

  // 2) Point the favicon <link> at the configured path (if any). Keep the
  // existing <link> tag as a fallback when no custom favicon is set.
  if (settings.favicon) {
    html = html.replace(
      /<link\s+rel="icon"[^>]*>/i,
      `<link rel="icon" href="${escapeAttr(settings.favicon)}" />`
    );
  }

  // 3) Inject the settings global as the FIRST script in <head> so the
  // existing bootstrap script (which reads window.__publicSettings) sees
  // it. If the marker is already there from a prior inject (shouldn't
  // happen since we read from disk each time, but be safe), replace it.
  const scriptTag = `<script>window.__publicSettings=${payload};</script>`;
  if (/window\.__publicSettings\s*=/.test(html)) {
    html = html.replace(/<script>window\.__publicSettings=[^<]*<\/script>/, scriptTag);
  } else {
    // Insert right after <head ...> so it runs before any other script.
    html = html.replace(/<head(\s[^>]*)?>/i, (match) => `${match}\n    ${scriptTag}`);
  }

  return html;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}
