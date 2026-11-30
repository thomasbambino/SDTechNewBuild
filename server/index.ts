import express, { type Request, Response, NextFunction } from "express";
import path from 'path';
import { registerRoutes } from "./routes";
import { setupVite, serveStatic, log } from "./vite";
import { registerStripeWebhook } from "./stripeWebhook";
import { runBootMigrations } from "./migrations";

const app = express();

// Stripe webhook MUST receive the raw body for signature verification, so
// it's mounted BEFORE express.json() otherwise the JSON parser would
// consume and replace the body with a parsed object.
registerStripeWebhook(app);

app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// Serve user-uploaded files (logo/favicon/docs) from client/public.
// In production this directory is a Railway volume mount so uploads
// survive deploys.
app.use(express.static(path.join(process.cwd(), 'client/public')));

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;

  res.on("finish", () => {
    if (path.startsWith("/api")) {
      log(`${req.method} ${path} ${res.statusCode} in ${Date.now() - start}ms`);
    }
  });

  next();
});

(async () => {
  // Apply any pending additive schema changes before the app starts serving.
  // Safe to run on every boot — statements are `ADD COLUMN IF NOT EXISTS`.
  await runBootMigrations();

  const server = await registerRoutes(app);

  app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";
    console.error(`[error] ${req.method} ${req.path}`, err);
    res.status(status).json({ message });
  });

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (app.get("env") === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  // ALWAYS serve the app on port 5000
  // this serves both the API and the client.
  // It is the only port that is not firewalled.
  const port = 5000;
  server.listen({
    port,
    host: "0.0.0.0",
    reusePort: true,
  }, () => {
    log(`serving on port ${port}`);
  });
})();
