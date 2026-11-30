// Standalone webhook mount — kept separate from routes.ts so it can be
// registered BEFORE express.json() (Stripe signature verification needs the
// raw request body).

import express, { type Express } from "express";
import { stripe, handleWebhookEvent } from "./stripe";

export function registerStripeWebhook(app: Express) {
  app.post(
    "/api/stripe/webhook",
    express.raw({ type: "application/json" }),
    async (req, res) => {
      if (!stripe) return res.status(503).json({ message: "Stripe not configured" });
      const sig = req.headers["stripe-signature"] as string | undefined;
      const secret = process.env.STRIPE_WEBHOOK_SECRET;
      if (!sig || !secret) {
        return res.status(400).json({ message: "Missing signature or STRIPE_WEBHOOK_SECRET" });
      }
      let event;
      try {
        event = stripe.webhooks.constructEvent(req.body, sig, secret);
      } catch (err: any) {
        console.error("[stripe] webhook signature verification failed", err?.message);
        return res.status(400).json({ message: `Webhook Error: ${err?.message}` });
      }
      try {
        await handleWebhookEvent(event);
        res.json({ received: true });
      } catch (err: any) {
        console.error(`[stripe] webhook handler failed for ${event.type}`, err);
        res.status(500).json({ message: "Webhook handler failed" });
      }
    }
  );
}
