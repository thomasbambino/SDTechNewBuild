// Rewrites index.html on every response so the shell the browser receives
// already contains:
//   - the configured <title>
//   - the configured favicon
//   - window.__publicSettings  (read by the bootstrap script in index.html
//     to apply theme/title/favicon/primary-color before React mounts)
//   - window.__initialData     (read by main.tsx to pre-seed React Query's
//     cache so no admin-configurable UI content ever flashes defaults)

import type { InitialData } from "./initialData";

function safeJson(value: unknown): string {
  // Escape `<` so an inline `</script>` inside the payload can't break out.
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

export function injectInitialData(html: string, initial: InitialData): string {
  const { publicSettings, queries } = initial;

  // 1) <title>
  html = html.replace(
    /<title>[^<]*<\/title>/i,
    `<title>${escapeHtml(publicSettings.siteTitle)}</title>`
  );

  // 2) favicon
  if (publicSettings.favicon) {
    html = html.replace(
      /<link\s+rel="icon"[^>]*>/i,
      `<link rel="icon" href="${escapeAttr(publicSettings.favicon)}" />`
    );
  }

  // 3) Globals injected as the first scripts in <head> so they're defined
  // before the bootstrap script (which reads window.__publicSettings) and
  // before main.tsx (which reads window.__initialData).
  const scripts =
    `<script>window.__publicSettings=${safeJson(publicSettings)};</script>` +
    `<script>window.__initialData=${safeJson({ queries })};</script>`;

  // Replace existing globals if present (shouldn't happen since we read
  // fresh from disk each time, but be defensive).
  if (/window\.__publicSettings\s*=/.test(html)) {
    html = html.replace(
      /<script>window\.__publicSettings=[^<]*<\/script>(?:<script>window\.__initialData=[^<]*<\/script>)?/,
      scripts
    );
  } else {
    html = html.replace(/<head(\s[^>]*)?>/i, (match) => `${match}\n    ${scripts}`);
  }

  return html;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}
