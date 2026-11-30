// Stripe integration — plan sync, customer/subscription lifecycle, webhook.
//
// Design:
//   service_plans rows ↔ Stripe Product + recurring Price (USD, monthly).
//   clients rows      ↔ Stripe Customer.
//   client_plans rows ↔ Stripe Subscription. The Stripe columns on
//   client_plans are a cache of the subscription's current state kept fresh
//   by webhook events. Stripe is always the source of truth for billing.
//
// Stripe Prices are immutable. When the admin edits a plan's monthlyPrice,
// we create a new Price, point the Product's default_price at it, and
// migrate existing active subscriptions by swapping the subscription item
// to the new price.

import Stripe from "stripe";
import { storage } from "./storage";
import type { ServicePlan, Client, ClientPlan } from "@shared/schema";

const secret = process.env.STRIPE_SECRET_KEY;

export const stripeEnabled = !!secret;

// A single shared client instance. `null` when STRIPE_SECRET_KEY isn't
// configured so the server can still boot (e.g. local dev without keys);
// routes that call Stripe will 503 in that case.
export const stripe: Stripe | null = secret
  ? new Stripe(secret, { apiVersion: "2024-12-18.acacia" as any })
  : null;

function requireStripe(): Stripe {
  if (!stripe) throw new Error("Stripe is not configured (STRIPE_SECRET_KEY missing)");
  return stripe;
}

// ─── Plan ↔ Product/Price sync ──────────────────────────────────────────────

/**
 * Create or update the Stripe Product + Price for a service plan. Returns
 * the up-to-date productId / priceId and persists them back to the plan row.
 * Safe to call repeatedly (idempotent for unchanged plans).
 */
export async function syncPlanToStripe(plan: ServicePlan): Promise<{ productId: string; priceId: string } | null> {
  if (!stripe) return null;
  const s = stripe;

  const unitAmount = Math.round((plan.monthlyPrice || 0) * 100);
  if (unitAmount <= 0) return null; // $0 plans aren't billable — skip Stripe entirely.

  let productId = plan.stripeProductId || undefined;
  let priceId = plan.stripePriceId || undefined;

  // Product: create if missing, otherwise update display fields.
  if (!productId) {
    const product = await s.products.create({
      name: plan.name,
      description: plan.description || undefined,
      active: plan.isActive !== false,
      metadata: { servicePlanId: String(plan.id) },
    });
    productId = product.id;
  } else {
    await s.products.update(productId, {
      name: plan.name,
      description: plan.description || undefined,
      active: plan.isActive !== false,
    });
  }

  // Price: Stripe prices are immutable, so if amount changed we create a new
  // one and archive the old. Compare against the current Price's unit_amount.
  let needsNewPrice = !priceId;
  if (priceId) {
    try {
      const existing = await s.prices.retrieve(priceId);
      if (existing.unit_amount !== unitAmount || existing.currency !== "usd") {
        needsNewPrice = true;
      }
    } catch {
      needsNewPrice = true;
    }
  }

  if (needsNewPrice) {
    const oldPriceId = priceId;
    const price = await s.prices.create({
      product: productId,
      currency: "usd",
      unit_amount: unitAmount,
      recurring: { interval: "month" },
      metadata: { servicePlanId: String(plan.id) },
    });
    priceId = price.id;
    await s.products.update(productId, { default_price: priceId });
    if (oldPriceId) {
      try { await s.prices.update(oldPriceId, { active: false }); } catch { /* best-effort */ }
    }
    // Migrate any active subscriptions on this plan onto the new price so
    // the next renewal bills at the new amount.
    await migrateActiveSubscriptionsToPrice(plan.id, priceId);
  }

  await storage.updateServicePlan(plan.id, {
    stripeProductId: productId,
    stripePriceId: priceId,
  });

  return { productId, priceId: priceId! };
}

async function migrateActiveSubscriptionsToPrice(planId: number, newPriceId: string) {
  if (!stripe) return;
  const subs = await storage.getActiveSubscriptionsForPlan(planId);
  for (const sub of subs) {
    if (!sub.stripeSubscriptionId) continue;
    try {
      const existing = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId);
      const itemId = existing.items.data[0]?.id;
      if (!itemId) continue;
      await stripe.subscriptions.update(sub.stripeSubscriptionId, {
        items: [{ id: itemId, price: newPriceId }],
        proration_behavior: "none",
      });
    } catch (err) {
      console.error(`[stripe] failed to migrate sub ${sub.stripeSubscriptionId}`, err);
    }
  }
}

export async function archivePlanInStripe(plan: ServicePlan) {
  if (!stripe || !plan.stripeProductId) return;
  try { await stripe.products.update(plan.stripeProductId, { active: false }); } catch { /* best-effort */ }
}

// ─── Customer ───────────────────────────────────────────────────────────────

export async function ensureStripeCustomer(client: Client): Promise<string> {
  const s = requireStripe();
  if (client.stripeCustomerId) return client.stripeCustomerId;
  const customer = await s.customers.create({
    name: client.name,
    email: client.email || undefined,
    metadata: { clientId: String(client.id) },
  });
  await storage.updateClient(client.id, { stripeCustomerId: customer.id });
  return customer.id;
}

// ─── Payment method / SetupIntent ───────────────────────────────────────────

export async function createSetupIntent(client: Client): Promise<{ clientSecret: string; customerId: string }> {
  const s = requireStripe();
  const customerId = await ensureStripeCustomer(client);
  const si = await s.setupIntents.create({
    customer: customerId,
    // Dashboard payment-method settings (enabled on the Stripe account) drive
    // which methods appear. For a US SaaS this is usually just "card".
    automatic_payment_methods: { enabled: true },
    usage: "off_session",
  });
  return { clientSecret: si.client_secret!, customerId };
}

export async function getDefaultPaymentMethod(client: Client): Promise<{ last4: string; brand: string; expMonth: number; expYear: number } | null> {
  if (!stripe || !client.stripeCustomerId) return null;
  const customer = await stripe.customers.retrieve(client.stripeCustomerId);
  if (customer.deleted) return null;
  const pmId = (customer as Stripe.Customer).invoice_settings?.default_payment_method as string | null;
  if (!pmId) return null;
  const pm = await stripe.paymentMethods.retrieve(pmId);
  if (!pm.card) return null;
  return { last4: pm.card.last4, brand: pm.card.brand, expMonth: pm.card.exp_month, expYear: pm.card.exp_year };
}

export async function setDefaultPaymentMethod(client: Client, paymentMethodId: string): Promise<void> {
  const s = requireStripe();
  const customerId = await ensureStripeCustomer(client);
  await s.paymentMethods.attach(paymentMethodId, { customer: customerId });
  await s.customers.update(customerId, {
    invoice_settings: { default_payment_method: paymentMethodId },
  });
}

export async function detachPaymentMethod(client: Client): Promise<void> {
  if (!stripe || !client.stripeCustomerId) return;
  const customer = await stripe.customers.retrieve(client.stripeCustomerId);
  if (customer.deleted) return;
  const pmId = (customer as Stripe.Customer).invoice_settings?.default_payment_method as string | null;
  if (pmId) await stripe.paymentMethods.detach(pmId);
}

// ─── Subscription lifecycle ─────────────────────────────────────────────────

export async function createOrGetSubscription(opts: {
  client: Client;
  plan: ServicePlan;
  clientPlanId: number;
}): Promise<Stripe.Subscription> {
  const s = requireStripe();
  const sync = await syncPlanToStripe(opts.plan);
  if (!sync) throw new Error("Plan has no billable price");
  const customerId = await ensureStripeCustomer(opts.client);

  // Reuse the existing subscription if we already created one for this
  // client_plans row (idempotent subscribe).
  const existing = await storage.getClientPlanById(opts.clientPlanId);
  if (existing?.stripeSubscriptionId) {
    const sub = await s.subscriptions.retrieve(existing.stripeSubscriptionId);
    if (sub.status !== "canceled") return sub;
  }

  const sub = await s.subscriptions.create({
    customer: customerId,
    items: [{ price: sync.priceId }],
    // Allow incomplete so if there's no payment method yet, the subscription
    // still comes into existence in 'incomplete' state and the client can
    // attach a card later.
    payment_behavior: "default_incomplete",
    payment_settings: { save_default_payment_method: "on_subscription" },
    expand: ["latest_invoice.payment_intent"],
    metadata: { clientPlanId: String(opts.clientPlanId), clientId: String(opts.client.id), servicePlanId: String(opts.plan.id) },
  });

  await storage.updateClientPlanStripe(opts.clientPlanId, {
    stripeSubscriptionId: sub.id,
    stripeStatus: sub.status,
    currentPeriodEnd: subscriptionPeriodEnd(sub),
    cancelAtPeriodEnd: sub.cancel_at_period_end,
  });

  return sub;
}

// In the Stripe 2025+ API `current_period_end` lives on each subscription
// item rather than on the subscription itself. For a single-item sub we can
// just grab the first item's value.
function subscriptionPeriodEnd(sub: Stripe.Subscription): Date | null {
  const item = sub.items?.data?.[0] as any;
  const ts = item?.current_period_end;
  return typeof ts === "number" ? new Date(ts * 1000) : null;
}

export async function cancelSubscriptionAtPeriodEnd(subscriptionId: string): Promise<Stripe.Subscription> {
  const s = requireStripe();
  return await s.subscriptions.update(subscriptionId, { cancel_at_period_end: true });
}

export async function resumeSubscription(subscriptionId: string): Promise<Stripe.Subscription> {
  const s = requireStripe();
  return await s.subscriptions.update(subscriptionId, { cancel_at_period_end: false });
}

// ─── Invoices ───────────────────────────────────────────────────────────────

export async function listCustomerInvoices(client: Client, limit = 24): Promise<Array<{
  id: string; number: string | null; amountDue: number; amountPaid: number; status: string | null;
  created: number; periodStart: number | null; periodEnd: number | null;
  hostedInvoiceUrl: string | null; invoicePdf: string | null;
}>> {
  if (!stripe || !client.stripeCustomerId) return [];
  const list = await stripe.invoices.list({ customer: client.stripeCustomerId, limit });
  return list.data.map(inv => ({
    id: inv.id ?? "",
    number: inv.number ?? null,
    amountDue: inv.amount_due,
    amountPaid: inv.amount_paid,
    status: inv.status ?? null,
    created: inv.created,
    periodStart: inv.period_start ?? null,
    periodEnd: inv.period_end ?? null,
    hostedInvoiceUrl: inv.hosted_invoice_url ?? null,
    invoicePdf: inv.invoice_pdf ?? null,
  }));
}

// ─── Webhook ────────────────────────────────────────────────────────────────

export async function handleWebhookEvent(event: Stripe.Event): Promise<void> {
  switch (event.type) {
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const sub = event.data.object as Stripe.Subscription;
      const clientPlanId = Number(sub.metadata?.clientPlanId);
      if (!clientPlanId) break;
      await storage.updateClientPlanStripe(clientPlanId, {
        stripeSubscriptionId: sub.id,
        stripeStatus: sub.status,
        currentPeriodEnd: subscriptionPeriodEnd(sub),
        cancelAtPeriodEnd: sub.cancel_at_period_end,
        defaultPaymentMethodId: (sub.default_payment_method as string) || null,
      });
      // Reflect terminal states into the local status column so the "active
      // plan" lookup still behaves correctly.
      if (sub.status === "canceled") {
        await storage.setClientPlanStatus(clientPlanId, "cancelled");
      } else if (sub.status === "paused") {
        await storage.setClientPlanStatus(clientPlanId, "paused");
      } else {
        await storage.setClientPlanStatus(clientPlanId, "active");
      }
      break;
    }
    case "invoice.paid":
    case "invoice.payment_failed":
    case "invoice.payment_succeeded": {
      // No local state to mirror here yet — invoices are fetched on demand.
      // Hook point for future: email the client on payment_failed.
      break;
    }
    case "customer.updated": {
      const cust = event.data.object as Stripe.Customer;
      const pmId = cust.invoice_settings?.default_payment_method as string | null;
      const clientId = Number(cust.metadata?.clientId);
      if (!clientId || !pmId) break;
      // Propagate default PM to any active subscription for this client.
      await storage.setDefaultPaymentMethodForClient(clientId, pmId);
      break;
    }
  }
}
