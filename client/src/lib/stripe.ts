// Lazy loader for @stripe/stripe-js. We fetch the publishable key from
// /api/stripe/config at runtime instead of embedding it at build time so
// the same bundle works across environments.

import { loadStripe, type Stripe } from "@stripe/stripe-js";

let cached: Promise<Stripe | null> | null = null;

export async function getStripe(): Promise<Stripe | null> {
  if (cached) return cached;
  cached = (async () => {
    const res = await fetch("/api/stripe/config", { credentials: "include" });
    if (!res.ok) return null;
    const cfg = await res.json();
    if (!cfg.enabled || !cfg.publishableKey) return null;
    return await loadStripe(cfg.publishableKey);
  })();
  return cached;
}
