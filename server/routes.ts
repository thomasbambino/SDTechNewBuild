import type { Express, Request, Response, NextFunction } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { setupAuth, comparePasswords, hashPassword } from "./auth";
import { randomBytes } from "crypto";
import {
  insertClientSchema,
  insertProjectSchema,
  insertInquirySchema,
  insertDocumentSchema,
  insertContentSchema,
  insertUserSchema,
  InsertInquiry,
  InsertUser,
  PASSWORD_MIN_LENGTH,
  ProjectTask,
} from "@shared/schema";
import { ZodError } from "zod";
import { fromZodError } from "zod-validation-error";
import multer from "multer";
import path from "path";
import fs from "fs";
// `heic-convert` lets the server rescue HEIC files when client-side
// conversion (heic2any) chokes on newer / HDR / Live Photo variants.
import heicConvert from "heic-convert";
import {
  encryptFieldsArray,
  decryptFieldsArray,
  assertNoteCryptoReady,
} from "./noteCrypto";
import {
  sendNewAccountEmail,
  sendPasswordResetEmail,
  sendPasswordResetLinkEmail,
  sendTimelinePostEmail,
  sendAdminAlertEmail,
  sendTicketStatusEmail,
  sendAppointmentEmail,
} from "./email";
import {
  stripe,
  stripeEnabled,
  syncPlanToStripe,
  archivePlanInStripe,
  ensureStripeCustomer,
  createSetupIntent,
  getDefaultPaymentMethod,
  setDefaultPaymentMethod,
  detachPaymentMethod,
  createOrGetSubscription,
  cancelSubscriptionAtPeriodEnd,
  resumeSubscription,
  listCustomerInvoices,
} from "./stripe";
import { invalidateInitialDataCache } from "./initialData";
import { createHash } from "crypto";



// Auth middleware to ensure user is authenticated
const isAuthenticated = (req: Request, res: Response, next: NextFunction) => {
  if (req.isAuthenticated()) {
    return next();
  }
  res.status(401).json({ message: "Unauthorized" });
};

// Role middleware to ensure user has specific role
// Accepts one or more roles — a user with any of them passes.
const hasRole = (...roles: string[]) => (req: Request, res: Response, next: NextFunction) => {
  if (req.isAuthenticated() && req.user?.role && roles.includes(req.user.role)) {
    return next();
  }
  res.status(403).json({ message: "Forbidden: Insufficient permissions" });
};

// Convenience for "admin OR internal" — the common back-office gate.
// Strictly-admin endpoints (delete user, promote to admin, etc.) keep using
// `hasAdminAccess` directly.
const hasAdminAccess = hasRole("admin", "internal");

export async function registerRoutes(app: Express): Promise<Server> {
  // Fail fast if encryption for secret note fields isn't configured.
  assertNoteCryptoReady();

  // Set up authentication routes
  setupAuth(app);

  // Helper function to get file extension from MIME type.
  // SVG is intentionally excluded — serving user-supplied SVGs from the
  // same origin as the app is a stored-XSS vector.
  const getExtensionFromMimeType = (mimeType: string): string => {
    const mimeToExt: Record<string, string> = {
      'image/jpeg': '.jpg',
      'image/png': '.png',
      'image/gif': '.gif',
      'image/webp': '.webp',
      'image/x-icon': '.ico',
      'image/vnd.microsoft.icon': '.ico'
    };

    return mimeToExt[mimeType] || '.img';
  };

  // Read the leading bytes of a file once and reuse for magic-byte checks.
  const readLeadingBytes = (filePath: string, length: number): Buffer | null => {
    try {
      const fd = fs.openSync(filePath, 'r');
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, 0);
      fs.closeSync(fd);
      return buf;
    } catch {
      return null;
    }
  };

  const isBrowserSafeImage = (buf: Buffer): boolean => {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return true;
    // JPEG: FF D8 FF
    if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return true;
    // GIF: 47 49 46 38 ("GIF8")
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true;
    // WebP: 52 49 46 46 ?? ?? ?? ?? 57 45 42 50 ("RIFF....WEBP")
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
        buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true;
    // ICO: 00 00 01 00
    if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) return true;
    return false;
  };

  const isHeicFile = (buf: Buffer): boolean => {
    // HEIC/HEIF is ISOBMFF: bytes 4..7 = "ftyp", bytes 8..11 = brand code
    // like "heic", "heix", "hevc", "mif1", "msf1", "heim", "heis".
    if (buf.length < 12) return false;
    if (buf[4] !== 0x66 || buf[5] !== 0x74 || buf[6] !== 0x79 || buf[7] !== 0x70) return false;
    const brand = buf.slice(8, 12).toString('ascii');
    return ['heic', 'heix', 'hevc', 'heim', 'heis', 'mif1', 'msf1'].includes(brand);
  };
  
  // Configure multer for file uploads.
  // Everything goes to client/public/uploads — in production this is a
  // Railway volume mount, so files persist across deploys. There used to
  // be a second copy to server/public/uploads but it lived on ephemeral
  // disk and got wiped on every deploy anyway.
  const clientUploadDir = path.join(process.cwd(), 'client/public/uploads');

  if (!fs.existsSync(clientUploadDir)) {
    fs.mkdirSync(clientUploadDir, { recursive: true });
  }

  const multerStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, clientUploadDir),
    filename: (req, file, cb) => {
      const timestamp = Date.now();
      const ext = path.extname(file.originalname) || getExtensionFromMimeType(file.mimetype);
      const filename = `${file.fieldname}-${timestamp}${ext}`;
      cb(null, filename);
    }
  });
  
  const upload = multer({
    storage: multerStorage,
    fileFilter: (req, file, cb) => {
      // Allow-list of raster image mimetypes. SVG is intentionally rejected.
      // HEIC/HEIF is accepted here but transcoded to JPEG on disk below —
      // either by heic2any client-side or heicConvert server-side as a
      // fallback — so downstream consumers always see a browser-safe image.
      // The mimetype is client-supplied; magic bytes are re-verified
      // post-write via verifyUploadedImage() on each route that uses this
      // upload.
      const allowed = new Set([
        'image/jpeg', 'image/png', 'image/gif', 'image/webp',
        'image/x-icon', 'image/vnd.microsoft.icon',
        'image/heic', 'image/heif',
      ]);
      const ext = path.extname(file.originalname).toLowerCase();
      if (allowed.has(file.mimetype) || ext === '.heic' || ext === '.heif') {
        cb(null, true);
      } else {
        cb(new Error('Only PNG, JPEG, GIF, WebP, HEIC, or ICO images are allowed'));
      }
    },
    limits: {
      // HEIC originals from recent iPhones can hit ~4-6 MB; JPEGs from a
      // DSLR regularly hit 10+ MB. 15 MB gives headroom without opening
      // us up to multi-hundred-MB uploads.
      fileSize: 15 * 1024 * 1024
    }
  });

  // Post-write verification: image uploads must pass magic-byte check.
  // If the bytes are HEIC, transcode to JPEG right here so clients only ever
  // need to render browser-safe formats.
  // Call this inside a route handler after `upload.single(...)` has run.
  const verifyUploadedImage = async (req: Request, res: Response): Promise<boolean> => {
    if (!req.file) return true;
    const filePath = path.join(clientUploadDir, req.file.filename);
    const header = readLeadingBytes(filePath, 24);
    if (!header) {
      try { fs.unlinkSync(filePath); } catch { /* swallow */ }
      res.status(400).json({ message: "Could not read uploaded file" });
      return false;
    }

    if (isHeicFile(header)) {
      try {
        const input = fs.readFileSync(filePath);
        const output = await heicConvert({
          buffer: input as unknown as ArrayBufferLike,
          format: "JPEG",
          quality: 0.9,
        });
        const newFilename = req.file.filename.replace(/\.[^.]+$/, "") + ".jpg";
        const newPath = path.join(clientUploadDir, newFilename);
        fs.writeFileSync(newPath, Buffer.from(output));
        // Delete the HEIC original and swap req.file to point at the JPEG so
        // the route handler sees the transcoded result.
        try { fs.unlinkSync(filePath); } catch { /* swallow */ }
        req.file.filename = newFilename;
        req.file.path = newPath;
        req.file.mimetype = "image/jpeg";
        return true;
      } catch (err) {
        console.error("HEIC → JPEG conversion failed", err);
        try { fs.unlinkSync(filePath); } catch { /* swallow */ }
        res.status(400).json({ message: "Could not convert HEIC image. Try exporting as JPEG from Photos and re-uploading." });
        return false;
      }
    }

    if (!isBrowserSafeImage(header)) {
      try { fs.unlinkSync(filePath); } catch { /* swallow */ }
      res.status(400).json({ message: "Uploaded file is not a valid image" });
      return false;
    }
    return true;
  };

  // Handler for zod validation errors
  const validateRequest = (schema: any) => (req: Request, res: Response, next: NextFunction) => {
    try {
      // Replace req.body with the parsed result so schema coercions
      // (e.g. z.coerce.date() turning ISO strings into Date objects)
      // actually reach the route handler.
      req.body = schema.parse(req.body);
      next();
    } catch (error) {
      if (error instanceof ZodError) {
        const validationError = fromZodError(error);
        return res.status(400).json({ message: validationError.message });
      }
      next(error);
    }
  };

  // Public routes
  app.post("/api/inquiries", async (req, res, next) => {
    try {
      const { name, email, phone, message, address, city, state, zip } = req.body;

      if (!name || !email || !message) {
        return res.status(400).json({ message: "name, email, and message are required" });
      }

      // Build full message including address details
      const fullMessage = [
        message,
        address || city || state || zip ? `\nAddress: ${[address, city, state, zip].filter(Boolean).join(', ')}` : '',
      ].join('');

      const inquiry = await storage.createInquiry({
        name,
        email,
        phone: phone || '',
        message: fullMessage,
        status: 'pending',
      });

      await storage.createActivity({
        userId: undefined,
        action: "Inquiry Submitted",
        details: `New inquiry from ${inquiry.name}`,
        entityType: "inquiry",
        entityId: inquiry.id
      });

      // Note: we used to also create a clients row here, but that duplicated
      // records every time a visitor submitted the form. The admin inquiry
      // approval flow creates the client when the inquiry is accepted.

      // Fire-and-forget: create in FreshBooks if connected
      (async () => {
        try {
          const { freshbooksService } = await import("./freshbooks");
          const connected = await freshbooksService.isConnected();
          if (!connected) return;

          const nameParts = name.trim().split(' ');
          await freshbooksService.createClient({
            firstName: nameParts[0] || name,
            lastName: nameParts.slice(1).join(' ') || '',
            email,
            phone: phone || '',
            address: address || '',
            city: city || '',
            state: state || '',
            zip: zip || '',
          });
        } catch (fbErr) {
          console.error('FreshBooks client creation failed (non-blocking):', fbErr);
        }
      })();

      res.status(201).json(inquiry);
    } catch (error) {
      next(error);
    }
  });
  
  app.get("/api/content/:type", async (req, res, next) => {
    try {
      const { type } = req.params;
      const contents = await storage.getContentByType(type);
      res.json(contents);
    } catch (error) {
      next(error);
    }
  });
  
  // Editable UI strings — public read, admin write. Returns the overrides
  // as a { key: value } dict so the client can look up with a cheap O(1).
  app.get("/api/site-strings", async (req, res, next) => {
    try {
      const rows = await storage.getAllSiteStrings();
      const dict: Record<string, string> = {};
      for (const row of rows) dict[row.key] = row.value;
      res.json(dict);
    } catch (error) {
      next(error);
    }
  });

  app.put("/api/site-strings", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const body = req.body;
      if (!body || typeof body !== "object") {
        return res.status(400).json({ message: "Body must be an object of { key: value }" });
      }
      const entries: { key: string; value: string }[] = [];
      for (const [key, value] of Object.entries(body)) {
        if (typeof key !== "string" || !key) continue;
        if (typeof value !== "string") {
          return res.status(400).json({ message: `Value for "${key}" must be a string` });
        }
        if (key.length > 128) return res.status(400).json({ message: `Key too long: ${key}` });
        if (value.length > 4000) return res.status(400).json({ message: `Value too long for "${key}"` });
        entries.push({ key, value });
      }
      await storage.upsertSiteStrings(entries);
      invalidateInitialDataCache();
      await storage.createActivity({
        userId: req.user?.id,
        action: "Site Text Updated",
        details: `Updated ${entries.length} UI string${entries.length === 1 ? "" : "s"}`,
        entityType: "settings",
        entityId: 0,
      });
      res.json({ updated: entries.length });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/settings/public", async (req, res, next) => {
    try {
      const settings = await storage.getSettings();

      // Always return every public field with a usable default so the
      // homepage/auth page don't render as a blank title when the DB
      // row hasn't been created yet.
      res.json({
        companyName: settings?.companyName ?? "SD Tech Pros",
        logoPath: settings?.logoPath ?? null,
        primaryColor: settings?.primaryColor ?? "hsl(222.2 47.4% 11.2%)",
        theme: settings?.theme ?? "light",
        radius: settings?.radius ?? 0.5,
        siteTitle: settings?.siteTitle ?? "SD Tech Pros Client Portal",
        siteDescription: settings?.siteDescription ?? null,
        favicon: settings?.favicon ?? null,
        contactEmail: settings?.contactEmail ?? null,
        contactPhone: settings?.contactPhone ?? null,
        contactAddress: settings?.contactAddress ?? null,
      });
    } catch (error) {
      next(error);
    }
  });

  // Dashboard data
  app.get("/api/dashboard/admin", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const clients = await storage.getAllClients();
      const projects = await storage.getAllProjects();
      const invoices = await storage.getAllInvoices();
      const pendingInquiries = await storage.getPendingInquiries();
      const recentActivities = await storage.getRecentActivities(5);

      const clientNameById = new Map(clients.map(c => [c.id, c.name]));
      const projectInfoById = new Map(projects.map(p => [p.id, { name: p.name, clientName: clientNameById.get(p.clientId) ?? null }]));

      // Open-task total and recent-photo strip via small raw queries — keeps the
      // dashboard snappy without stuffing more helpers into IStorage.
      const [{ count: openTasksCount }] = await (storage as any).client`
        SELECT COUNT(*)::int AS count FROM project_tasks WHERE completed_at IS NULL
      `;

      const photoRows = await (storage as any).client<{ id: number; projectId: number; imagePaths: string | null; createdAt: string; title: string }[]>`
        SELECT id, project_id AS "projectId", image_paths AS "imagePaths",
               created_at AS "createdAt", title
        FROM milestones
        WHERE image_paths IS NOT NULL AND image_paths <> '[]' AND image_paths <> ''
        ORDER BY created_at DESC
        LIMIT 24
      `;
      const recentPhotos: { url: string; projectName: string | null; clientName: string | null; postTitle: string; createdAt: string; milestoneId: number; projectId: number }[] = [];
      for (const row of photoRows) {
        try {
          const urls: string[] = JSON.parse(row.imagePaths || "[]");
          const pinfo = projectInfoById.get(row.projectId);
          for (const url of urls) {
            if (recentPhotos.length >= 8) break;
            recentPhotos.push({
              url,
              projectName: pinfo?.name ?? null,
              clientName: pinfo?.clientName ?? null,
              postTitle: row.title,
              createdAt: row.createdAt,
              milestoneId: row.id,
              projectId: row.projectId,
            });
          }
        } catch { /* skip malformed JSON */ }
        if (recentPhotos.length >= 8) break;
      }

      // Calculate stats
      const activeProjects = projects.filter(p => p.status === "in_progress").length;
      const totalClients = clients.length;

      // Calculate outstanding invoices
      const outstandingInvoices = invoices
        .filter(i => i.status === "pending" || i.status === "overdue")
        .reduce((sum, invoice) => sum + (invoice.amount || 0), 0);

      const newInquiriesCount = pendingInquiries.length;

      res.json({
        stats: {
          activeProjects,
          totalClients,
          outstandingInvoices,
          newInquiriesCount,
          openTasksCount,
        },
        recentActivities,
        pendingInquiries,
        // Attach clientName so the "Active jobs" widget can show which client
        // each project belongs to. Uses the same clientNameById map built for
        // the recentPhotos annotation above.
        recentProjects: projects.map(p => ({ ...p, clientName: clientNameById.get(p.clientId) ?? null })).slice(0, 5),
        recentPhotos,
      });
    } catch (error) {
      next(error);
    }
  });
  
  app.get("/api/dashboard/client", isAuthenticated, async (req, res, next) => {
    try {
      // Get client associated with the current user
      const client = await storage.getClientForUser(req.user?.id as number);

      if (!client) {
        return res.status(404).json({ message: "Client profile not found" });
      }

      // Get client projects, invoices, and documents
      const projects = await storage.getProjectsByClientId(client.id);
      const invoices = await storage.getInvoicesByClientId(client.id);
      const documents = await storage.getDocumentsByClientId(client.id);

      res.json({
        client,
        projects,
        invoices,
        documents
      });
    } catch (error) {
      next(error);
    }
  });

  // Timeline for a client's dashboard — milestones across every project,
  // joined with the project name and the author's display name. Reverse
  // chronological.
  app.get("/api/timeline/client", isAuthenticated, async (req, res, next) => {
    try {
      let clientId: number;
      if (req.user?.role === "admin") {
        if (!req.query.clientId) return res.status(400).json({ message: "clientId required" });
        clientId = parseInt(req.query.clientId as string);
      } else {
        const client = await storage.getClientForUser(req.user!.id);
        if (!client) return res.status(404).json({ message: "Client profile not found" });
        clientId = client.id;
      }

      const projects = await storage.getProjectsByClientId(clientId);
      const projectNameById = new Map(projects.map(p => [p.id, p.name]));

      const allMilestones = (await Promise.all(
        projects.map(p => storage.getMilestonesByProjectId(p.id))
      )).flat();

      const authorIds = Array.from(new Set(allMilestones.map(m => m.createdBy).filter((v): v is number => v != null)));
      const authors = await Promise.all(authorIds.map(id => storage.getUser(id)));
      const authorNameById = new Map<number, string>();
      authors.forEach(u => { if (u) authorNameById.set(u.id, u.name); });

      const engagement = await storage.getPostEngagement(
        allMilestones.map(m => m.id),
        req.user!.id,
      );

      const timeline = allMilestones.map(m => {
        const eng = engagement.get(m.id) ?? { likeCount: 0, commentCount: 0, likedByMe: false };
        return {
          id: m.id,
          projectId: m.projectId,
          projectName: projectNameById.get(m.projectId) ?? null,
          title: m.title,
          notes: m.notes,
          imagePaths: m.imagePaths,
          authorName: m.createdBy ? authorNameById.get(m.createdBy) ?? null : null,
          createdAt: m.createdAt,
          likeCount: eng.likeCount,
          commentCount: eng.commentCount,
          likedByMe: eng.likedByMe,
        };
      }).sort((a, b) => new Date(b.createdAt!).getTime() - new Date(a.createdAt!).getTime());

      res.json(timeline);
    } catch (error) {
      next(error);
    }
  });

  // Client routes
  app.get("/api/clients", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const clients = await storage.getAllClients();
      res.json(clients);
    } catch (error) {
      next(error);
    }
  });
  
  app.post("/api/clients", isAuthenticated, hasAdminAccess, validateRequest(insertClientSchema), async (req, res, next) => {
    try {
      const client = await storage.createClient(req.body);
      
      await storage.createActivity({
        userId: req.user?.id,
        action: "Client Created",
        details: `New client created: ${client.name}`,
        entityType: "client",
        entityId: client.id
      });
      
      res.status(201).json(client);
    } catch (error) {
      next(error);
    }
  });
  
  app.get("/api/clients/:id", isAuthenticated, async (req, res, next) => {
    try {
      const client = await storage.getClient(parseInt(req.params.id));
      
      if (!client) {
        return res.status(404).json({ message: "Client not found" });
      }
      
      // Check if user is admin or the client is associated with the user
      if (req.user?.role !== "admin" && client.userId !== req.user?.id) {
        return res.status(403).json({ message: "Forbidden: You don't have access to this client" });
      }
      
      res.json(client);
    } catch (error) {
      next(error);
    }
  });
  
  app.put("/api/clients/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const clientId = parseInt(req.params.id);
      const updatedClient = await storage.updateClient(clientId, req.body);

      if (!updatedClient) {
        return res.status(404).json({ message: "Client not found" });
      }

      await storage.createActivity({
        userId: req.user?.id,
        action: "Client Updated",
        details: `Client ${updatedClient.name} updated`,
        entityType: "client",
        entityId: updatedClient.id
      });

      res.json(updatedClient);
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/clients/:id/related-counts", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const counts = await storage.getClientRelatedCounts(parseInt(req.params.id));
      res.json(counts);
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/clients/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const clientId = parseInt(req.params.id);
      const client = await storage.getClient(clientId);
      if (!client) return res.status(404).json({ message: "Client not found" });

      const counts = await storage.getClientRelatedCounts(clientId);
      const blockers = Object.entries(counts).filter(([, n]) => n > 0);
      if (blockers.length > 0) {
        return res.status(409).json({
          message: "Client has attached items that must be removed first.",
          counts,
        });
      }

      await storage.deleteClient(clientId);

      await storage.createActivity({
        userId: req.user?.id,
        action: "Client Deleted",
        details: `Client deleted: ${client.name}`,
        entityType: "client",
        entityId: clientId,
      });

      res.sendStatus(204);
    } catch (error) {
      next(error);
    }
  });

  // Project routes
  app.get("/api/projects", isAuthenticated, async (req, res, next) => {
    try {
      // If admin, return all projects, else return only client's projects
      if (req.user?.role === "admin") {
        const projects = await storage.getAllProjects();
        return res.json(projects);
      }
      
      // For client users, find their client record and get projects
      const client = await storage.getClientForUser(req.user?.id as number);
      
      if (!client) {
        return res.status(404).json({ message: "Client profile not found" });
      }
      
      const projects = await storage.getProjectsByClientId(client.id);
      res.json(projects);
    } catch (error) {
      next(error);
    }
  });
  
  app.post("/api/projects", isAuthenticated, hasAdminAccess, validateRequest(insertProjectSchema), async (req, res, next) => {
    try {
      const project = await storage.createProject(req.body);
      
      await storage.createActivity({
        userId: req.user?.id,
        action: "Project Created",
        details: `New project created: ${project.name}`,
        entityType: "project",
        entityId: project.id
      });
      
      res.status(201).json(project);
    } catch (error) {
      next(error);
    }
  });
  
  app.get("/api/projects/:id", isAuthenticated, async (req, res, next) => {
    try {
      const project = await storage.getProject(parseInt(req.params.id));
      
      if (!project) {
        return res.status(404).json({ message: "Project not found" });
      }
      
      // If user is not admin, check if the project belongs to their client
      if (req.user?.role !== "admin") {
        const client = await storage.getClientForUser(req.user?.id as number);
        
        if (!client || project.clientId !== client.id) {
          return res.status(403).json({ message: "Forbidden: You don't have access to this project" });
        }
      }
      
      res.json(project);
    } catch (error) {
      next(error);
    }
  });
  
  app.put("/api/projects/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const projectId = parseInt(req.params.id);
      // Coerce ISO date strings → Date for drizzle; partial() so any
      // subset of fields is fine on an update.
      const body = insertProjectSchema.partial().parse(req.body);
      const updatedProject = await storage.updateProject(projectId, body);

      if (!updatedProject) {
        return res.status(404).json({ message: "Project not found" });
      }

      await storage.createActivity({
        userId: req.user?.id,
        action: "Project Updated",
        details: `Project ${updatedProject.name} updated`,
        entityType: "project",
        entityId: updatedProject.id
      });

      res.json(updatedProject);
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/projects/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const projectId = parseInt(req.params.id);
      const project = await storage.getProject(projectId);
      if (!project) return res.status(404).json({ message: "Project not found" });

      await storage.deleteProject(projectId);

      await storage.createActivity({
        userId: req.user?.id,
        action: "Project Deleted",
        details: `Project deleted: ${project.name}`,
        entityType: "project",
        entityId: projectId,
      });

      res.sendStatus(204);
    } catch (error) {
      next(error);
    }
  });

  // Invoice routes
  app.get("/api/invoices", isAuthenticated, async (req, res, next) => {
    try {
      // If admin, return all invoices, else return only client's invoices
      if (req.user?.role === "admin") {
        const invoices = await storage.getAllInvoices();
        return res.json(invoices);
      }
      
      // For client users, find their client record and get invoices
      const client = await storage.getClientForUser(req.user?.id as number);
      
      if (!client) {
        return res.status(404).json({ message: "Client profile not found" });
      }
      
      const invoices = await storage.getInvoicesByClientId(client.id);
      res.json(invoices);
    } catch (error) {
      next(error);
    }
  });
  
  app.get("/api/projects/:id/invoices", isAuthenticated, async (req, res, next) => {
    try {
      const projectId = parseInt(req.params.id);
      const project = await storage.getProject(projectId);
      
      if (!project) {
        return res.status(404).json({ message: "Project not found" });
      }
      
      // If user is not admin, check if the project belongs to their client
      if (req.user?.role !== "admin") {
        const client = await storage.getClientForUser(req.user?.id as number);
        
        if (!client || project.clientId !== client.id) {
          return res.status(403).json({ message: "Forbidden: You don't have access to this project" });
        }
      }
      
      const invoices = await storage.getInvoicesByProjectId(projectId);
      res.json(invoices);
    } catch (error) {
      next(error);
    }
  });

  // Document routes
  app.get("/api/documents", isAuthenticated, async (req, res, next) => {
    try {
      // If admin, return all documents (optionally filtered by projectId)
      if (req.user?.role === "admin") {
        if (req.query.projectId) {
          const projectId = parseInt(req.query.projectId as string);
          const documents = await storage.getDocumentsByProjectId(projectId);
          return res.json(documents);
        }
        const documents = await storage.getAllDocuments();
        return res.json(documents);
      }
      
      // For client users, find their client record and get documents
      const client = await storage.getClientForUser(req.user?.id as number);
      
      if (!client) {
        return res.status(404).json({ message: "Client profile not found" });
      }
      
      const documents = await storage.getDocumentsByClientId(client.id);
      res.json(documents);
    } catch (error) {
      next(error);
    }
  });
  
  app.post("/api/documents", isAuthenticated, validateRequest(insertDocumentSchema), async (req, res, next) => {
    try {
      // If not admin, ensure document is associated with user's client
      if (req.user?.role !== "admin") {
        const client = await storage.getClientForUser(req.user?.id as number);
        
        if (!client) {
          return res.status(404).json({ message: "Client profile not found" });
        }
        
        // Ensure document is for user's client
        if (req.body.clientId && req.body.clientId !== client.id) {
          return res.status(403).json({ message: "Forbidden: You can only upload documents for your own account" });
        }
        
        // Set client ID if not provided
        if (!req.body.clientId) {
          req.body.clientId = client.id;
        }
      }
      
      const document = await storage.createDocument({
        ...req.body,
        uploadedBy: req.user?.id
      });
      
      await storage.createActivity({
        userId: req.user?.id,
        action: "Document Uploaded",
        details: `New document uploaded: ${document.name}`,
        entityType: "document",
        entityId: document.id
      });
      
      res.status(201).json(document);
    } catch (error) {
      next(error);
    }
  });
  
  app.delete("/api/documents/:id", isAuthenticated, async (req, res, next) => {
    try {
      const documentId = parseInt(req.params.id);
      const document = await storage.getDocument(documentId);
      
      if (!document) {
        return res.status(404).json({ message: "Document not found" });
      }
      
      // Check permissions
      if (req.user?.role !== "admin" && document.uploadedBy !== req.user?.id) {
        return res.status(403).json({ message: "Forbidden: You don't have permission to delete this document" });
      }
      
      const deleted = await storage.deleteDocument(documentId);
      
      if (deleted) {
        await storage.createActivity({
          userId: req.user?.id,
          action: "Document Deleted",
          details: `Document deleted: ${document.name}`,
          entityType: "document",
          entityId: document.id
        });
        
        return res.status(204).send();
      }
      
      res.status(500).json({ message: "Failed to delete document" });
    } catch (error) {
      next(error);
    }
  });

  // Inquiry routes
  app.get("/api/inquiries", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const inquiries = await storage.getAllInquiries();
      res.json(inquiries);
    } catch (error) {
      next(error);
    }
  });
  
  app.get("/api/inquiries/pending", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const pendingInquiries = await storage.getPendingInquiries();
      res.json(pendingInquiries);
    } catch (error) {
      next(error);
    }
  });
  
  app.put("/api/inquiries/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const inquiryId = parseInt(req.params.id);
      const updatedInquiry = await storage.updateInquiry(inquiryId, req.body);
      
      if (!updatedInquiry) {
        return res.status(404).json({ message: "Inquiry not found" });
      }
      
      await storage.createActivity({
        userId: req.user?.id,
        action: "Inquiry Updated",
        details: `Inquiry status changed to ${updatedInquiry.status}`,
        entityType: "inquiry",
        entityId: updatedInquiry.id
      });
      
      res.json(updatedInquiry);
    } catch (error) {
      next(error);
    }
  });

  // Content management routes
  app.get("/api/contents", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const contents = await storage.getAllContents();
      res.json(contents);
    } catch (error) {
      next(error);
    }
  });
  
  app.post("/api/contents", isAuthenticated, hasAdminAccess, validateRequest(insertContentSchema), async (req, res, next) => {
    try {
      const content = await storage.createContent(req.body);
      invalidateInitialDataCache();

      await storage.createActivity({
        userId: req.user?.id,
        action: "Content Created",
        details: `New content created: ${content.title || content.type}`,
        entityType: "content",
        entityId: content.id
      });

      res.status(201).json(content);
    } catch (error) {
      next(error);
    }
  });

  app.put("/api/contents/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const contentId = parseInt(req.params.id);
      const updatedContent = await storage.updateContent(contentId, req.body);

      if (!updatedContent) {
        return res.status(404).json({ message: "Content not found" });
      }
      invalidateInitialDataCache();

      await storage.createActivity({
        userId: req.user?.id,
        action: "Content Updated",
        details: `Content updated: ${updatedContent.title || updatedContent.type}`,
        entityType: "content",
        entityId: updatedContent.id
      });

      res.json(updatedContent);
    } catch (error) {
      next(error);
    }
  });
  
  app.delete("/api/contents/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const contentId = parseInt(req.params.id);
      const content = await storage.getContent(contentId);
      
      if (!content) {
        return res.status(404).json({ message: "Content not found" });
      }
      
      const deleted = await storage.deleteContent(contentId);

      if (deleted) {
        invalidateInitialDataCache();
        await storage.createActivity({
          userId: req.user?.id,
          action: "Content Deleted",
          details: `Content deleted: ${content.title || content.type}`,
          entityType: "content",
          entityId: content.id
        });
        
        return res.status(204).send();
      }
      
      res.status(500).json({ message: "Failed to delete content" });
    } catch (error) {
      next(error);
    }
  });

  // Settings routes
  app.get("/api/settings", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const settings = await storage.getSettings();
      res.json(settings);
    } catch (error) {
      next(error);
    }
  });
  
  app.put("/api/settings", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const updatedSettings = await storage.updateSettings(req.body);
      invalidateInitialDataCache();

      if (updatedSettings) {
        await storage.createActivity({
          userId: req.user?.id,
          action: "Settings Updated",
          details: "System settings were updated",
          entityType: "settings",
          entityId: updatedSettings.id
        });
      }

      res.json(updatedSettings);
    } catch (error) {
      next(error);
    }
  });
  
  // Logo upload endpoint
  app.post("/api/settings/logo", isAuthenticated, hasAdminAccess, upload.single('logo'), async (req, res, next) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: "No file uploaded" });
      }
      if (!(await verifyUploadedImage(req, res))) return;

      const relativePath = `/uploads/${req.file.filename}`;

      const updatedSettings = await storage.updateSettings({
        logoPath: relativePath
      });
      invalidateInitialDataCache();

      if (updatedSettings) {
        await storage.createActivity({
          userId: req.user?.id,
          action: "Logo Updated",
          details: "Company logo was updated",
          entityType: "settings",
          entityId: updatedSettings.id
        });
      }
      
      res.json({ 
        url: relativePath,
        message: "Logo uploaded successfully" 
      });
    } catch (error) {
      next(error);
    }
  });
  
  // Favicon upload endpoint
  app.post("/api/settings/favicon", isAuthenticated, hasAdminAccess, upload.single('favicon'), async (req, res, next) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: "No file uploaded" });
      }
      if (!(await verifyUploadedImage(req, res))) return;

      const relativePath = `/uploads/${req.file.filename}`;


      console.log("Updating favicon path in settings to:", relativePath);
      
      const updatedSettings = await storage.updateSettings({
        favicon: relativePath
      });
      invalidateInitialDataCache();

      if (updatedSettings) {
        await storage.createActivity({
          userId: req.user?.id,
          action: "Favicon Updated",
          details: "Site favicon was updated",
          entityType: "settings",
          entityId: updatedSettings.id
        });
      }
      
      res.json({ 
        url: relativePath,
        message: "Favicon uploaded successfully" 
      });
    } catch (error) {
      next(error);
    }
  });

  // Content image upload endpoint
  app.post("/api/content/image", isAuthenticated, hasAdminAccess, upload.single('image'), async (req, res, next) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: "No file uploaded" });
      }
      if (!(await verifyUploadedImage(req, res))) return;
      const relativePath = `/uploads/${req.file.filename}`;
      res.json({ url: relativePath });
    } catch (error) {
      next(error);
    }
  });

  // Document file upload endpoint
  app.post("/api/documents/upload", isAuthenticated, upload.single('file'), async (req, res, next) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: "No file uploaded" });
      }

      const relativePath = `/uploads/${req.file.filename}`;

      const projectId = req.body.projectId ? parseInt(req.body.projectId) : null;
      const clientId = req.body.clientId ? parseInt(req.body.clientId) : null;

      const document = await storage.createDocument({
        name: req.body.name || req.file.originalname,
        path: relativePath,
        type: req.file.mimetype,
        size: req.file.size,
        projectId,
        clientId,
        uploadedBy: req.user?.id,
      });

      await storage.createActivity({
        userId: req.user?.id,
        action: "Document Uploaded",
        details: `Document uploaded: ${document.name}`,
        entityType: "document",
        entityId: document.id,
      });

      res.status(201).json(document);
    } catch (error) {
      next(error);
    }
  });

  // Activity routes
  app.get("/api/activities", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 20;
      const activities = await storage.getRecentActivities(limit);
      res.json(activities);
    } catch (error) {
      next(error);
    }
  });

  // Freshbooks API connection routes
  app.get("/api/api-connections/freshbooks", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      let connection = await storage.getApiConnection("freshbooks");

      // If the token is expired (or about to be) and we have a refresh
      // token, refresh it before responding so the admin page doesn't
      // show a stale "please reconnect" state.
      if (connection?.refreshToken && connection.isActive) {
        const expiresAt = connection.expiresAt ? new Date(connection.expiresAt).getTime() : 0;
        const needsRefresh = !expiresAt || Date.now() >= expiresAt - 60_000;
        if (needsRefresh) {
          try {
            const { freshbooksService } = await import("./freshbooks");
            await freshbooksService.refreshAccessToken();
            connection = await storage.getApiConnection("freshbooks");
          } catch (err) {
            console.error("Auto-refresh of FreshBooks token failed:", err);
          }
        }
      }

      res.json(connection || null);
    } catch (error) {
      next(error);
    }
  });

  // Initiate FreshBooks OAuth — redirects browser to FreshBooks authorization page
  app.get("/api/api-connections/freshbooks/auth", isAuthenticated, hasAdminAccess, (req, res) => {
    const clientId = process.env.FRESHBOOKS_CLIENT_ID;
    const redirectUri = process.env.FRESHBOOKS_REDIRECT_URI;
    if (!clientId || !redirectUri) {
      return res.status(400).json({ message: "FRESHBOOKS_CLIENT_ID and FRESHBOOKS_REDIRECT_URI environment variables are not set." });
    }
    const url = `https://my.freshbooks.com/service/auth/oauth/authorize?client_id=${clientId}&response_type=code&redirect_uri=${encodeURIComponent(redirectUri)}`;
    res.redirect(url);
  });

  const handleFreshbooksCallback = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { code, error } = req.query;
      if (error || !code) {
        return res.redirect("/admin/api-connections?error=freshbooks_denied");
      }

      const clientId = process.env.FRESHBOOKS_CLIENT_ID;
      const clientSecret = process.env.FRESHBOOKS_CLIENT_SECRET;
      const redirectUri = process.env.FRESHBOOKS_REDIRECT_URI;
      if (!clientId || !clientSecret || !redirectUri) {
        return res.redirect("/admin/api-connections?error=missing_env");
      }

      const tokenRes = await fetch("https://api.freshbooks.com/auth/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          client_id: clientId,
          client_secret: clientSecret,
          code,
          redirect_uri: redirectUri,
        }),
      });

      if (!tokenRes.ok) {
        const body = await tokenRes.text();
        console.error("FreshBooks token exchange failed:", body);
        return res.redirect("/admin/api-connections?error=token_exchange");
      }

      const tokenData = await tokenRes.json();
      const expiresAt = new Date(Date.now() + tokenData.expires_in * 1000);

      // Fetch account ID and business ID from the user profile
      let accountId: string | null = null;
      let businessId: string | null = null;
      try {
        const meRes = await fetch("https://api.freshbooks.com/auth/api/v1/users/me", {
          headers: { Authorization: `Bearer ${tokenData.access_token}` },
        });
        if (meRes.ok) {
          const me = await meRes.json();
          const bm = me.response?.business_memberships?.[0]?.business;
          accountId = bm?.account_id ?? null;
          businessId = bm?.id ? String(bm.id) : null;
        }
      } catch (e) {
        console.error("Failed to fetch FreshBooks account/business ID:", e);
      }

      await storage.updateApiConnection("freshbooks", {
        provider: "freshbooks",
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token,
        expiresAt,
        isActive: true,
        accountId,
        businessId,
      });

      await storage.createActivity({
        userId: (req.user as any)?.id,
        action: "FreshBooks Connected",
        details: "FreshBooks OAuth connection established",
        entityType: "api_connection",
        entityId: 0,
      });

      res.redirect("/admin/api-connections?connected=freshbooks");
    } catch (error) {
      next(error);
    }
  };

  // FreshBooks OAuth callback — registered redirect URI
  app.get("/auth/callback", isAuthenticated, hasAdminAccess, handleFreshbooksCallback);

  // FreshBooks OAuth callback — alternate path
  app.get("/api/api-connections/freshbooks/callback", isAuthenticated, hasAdminAccess, handleFreshbooksCallback);

  // Refresh FreshBooks token using stored refresh_token
  app.post("/api/api-connections/freshbooks/refresh", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const connection = await storage.getApiConnection("freshbooks");
      if (!connection?.refreshToken) {
        return res.status(400).json({ message: "No refresh token stored. Please reconnect." });
      }

      const clientId = process.env.FRESHBOOKS_CLIENT_ID;
      const clientSecret = process.env.FRESHBOOKS_CLIENT_SECRET;
      if (!clientId || !clientSecret) {
        return res.status(400).json({ message: "FRESHBOOKS_CLIENT_ID and FRESHBOOKS_CLIENT_SECRET environment variables are not set." });
      }

      const tokenRes = await fetch("https://api.freshbooks.com/auth/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "refresh_token",
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: connection.refreshToken,
        }),
      });

      if (!tokenRes.ok) {
        return res.status(502).json({ message: "Failed to refresh token. Please reconnect." });
      }

      const tokenData = await tokenRes.json();
      const expiresAt = new Date(Date.now() + tokenData.expires_in * 1000);

      // Preserve the existing refresh_token if the response omits one
      // (FreshBooks rotates on each refresh, but if that ever fails to
      // come back we don't want to erase the only way to re-auth).
      const updated = await storage.updateApiConnection("freshbooks", {
        provider: "freshbooks",
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token || connection.refreshToken,
        expiresAt,
        isActive: true,
      });

      res.json(updated);
    } catch (error) {
      next(error);
    }
  });

  // Disconnect FreshBooks
  app.delete("/api/api-connections/freshbooks", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const updated = await storage.updateApiConnection("freshbooks", {
        provider: "freshbooks",
        accessToken: null,
        refreshToken: null,
        expiresAt: null,
        isActive: false,
      });
      res.json(updated);
    } catch (error) {
      next(error);
    }
  });

  // Sync FreshBooks data
  app.post("/api/api-connections/freshbooks/sync", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const { freshbooksService } = await import("./freshbooks");
      await freshbooksService.syncAll();
      res.json({ message: "Sync completed successfully." });
    } catch (error) {
      next(error);
    }
  });

  // User Profile Update endpoint
  app.patch("/api/user/:id", isAuthenticated, async (req, res, next) => {
    try {
      const userId = parseInt(req.params.id);
      
      // Ensure the user can only update their own profile unless they're an admin
      if (req.user?.id !== userId && req.user?.role !== 'admin') {
        return res.status(403).json({ message: "Forbidden: You can only update your own profile" });
      }
      
      // Extract the fields we want to allow updating
      const { fullName, email, username } = req.body;
      const updateData: any = {};
      
      if (fullName) updateData.name = fullName;
      if (email) updateData.email = email;
      if (username) updateData.username = username;
      
      const updatedUser = await storage.updateUser(userId, updateData);
      
      if (!updatedUser) {
        return res.status(404).json({ message: "User not found" });
      }
      
      // Create activity record
      await storage.createActivity({
        userId: req.user?.id,
        action: "Profile Updated",
        details: `User ${updatedUser.username} updated their profile`,
        entityType: "user",
        entityId: updatedUser.id
      });
      
      // Don't send the password in the response
      const { password, ...userWithoutPassword } = updatedUser;
      res.json(userWithoutPassword);
    } catch (error) {
      next(error);
    }
  });
  
  // Change Password endpoint
  app.post("/api/user/change-password", isAuthenticated, async (req, res, next) => {
    try {
      const { currentPassword, newPassword } = req.body;
      
      if (!currentPassword || !newPassword) {
        return res.status(400).json({ message: "Current password and new password are required" });
      }

      if (newPassword.length < PASSWORD_MIN_LENGTH) {
        return res.status(400).json({ message: `Password must be at least ${PASSWORD_MIN_LENGTH} characters` });
      }

      const user = await storage.getUser(req.user?.id as number);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      
      // Verify current password
      const isPasswordValid = await comparePasswords(currentPassword, user.password);
      
      if (!isPasswordValid) {
        return res.status(401).json({ message: "Current password is incorrect" });
      }
      
      // Hash the new password
      const hashedPassword = await hashPassword(newPassword);
      
      // Update user with new password
      const updatedUser = await storage.updateUser(user.id, { 
        password: hashedPassword 
      });
      
      if (!updatedUser) {
        return res.status(500).json({ message: "Failed to update password" });
      }
      
      // Create activity record
      await storage.createActivity({
        userId: user.id,
        action: "Password Changed",
        details: `User ${user.username} changed their password`,
        entityType: "user",
        entityId: user.id
      });
      
      res.json({ message: "Password updated successfully" });
    } catch (error) {
      next(error);
    }
  });

  // User management routes
  app.get("/api/users", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const users = await storage.getAllUsers();
      
      // Remove password field from users
      const usersWithoutPassword = users.map(user => {
        const { password, ...userWithoutPassword } = user;
        return userWithoutPassword;
      });
      
      res.json(usersWithoutPassword);
    } catch (error) {
      next(error);
    }
  });
  
  app.post("/api/users", isAuthenticated, hasAdminAccess, validateRequest(insertUserSchema), async (req, res, next) => {
    try {
      const { password, ...userData } = req.body;

      const hashedPassword = await hashPassword(password);
      const user = await storage.createUser({
        ...userData,
        password: hashedPassword
      });

      await storage.createActivity({
        userId: req.user?.id,
        action: "User Created",
        details: `New user created: ${user.username}`,
        entityType: "user",
        entityId: user.id
      });

      // Email the credentials so the admin never has to copy-paste them manually.
      // Reports success/failure back so the dialog can tell the admin whether
      // to read the password out loud or trust the inbox.
      let emailSent = false;
      if (user.email) {
        emailSent = await sendNewAccountEmail({
          to: user.email,
          name: user.name,
          username: user.username,
          temporaryPassword: password,
        });
      }

      const { password: _, ...userWithoutPassword } = user;
      res.status(201).json({ ...userWithoutPassword, emailSent });
    } catch (error) {
      next(error);
    }
  });
  
  app.get("/api/users/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const userId = parseInt(req.params.id);
      const user = await storage.getUser(userId);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      
      // Remove password from response
      const { password, ...userWithoutPassword } = user;
      
      res.json(userWithoutPassword);
    } catch (error) {
      next(error);
    }
  });
  
  app.put("/api/users/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const userId = parseInt(req.params.id);
      const { role, ...otherUpdates } = req.body;

      // Check if user exists
      const existingUser = await storage.getUser(userId);
      if (!existingUser) {
        return res.status(404).json({ message: "User not found" });
      }

      // Only admins may change roles. Internal users may edit everything else.
      const wantsRoleChange = typeof role === "string" && role !== existingUser.role;
      if (wantsRoleChange && req.user?.role !== "admin") {
        return res.status(403).json({ message: "Only admins can change a user's role" });
      }

      const updatedUser = await storage.updateUser(userId, {
        ...otherUpdates,
        ...(wantsRoleChange ? { role } : {}),
        updatedAt: new Date()
      });
      
      if (!updatedUser) {
        return res.status(500).json({ message: "Failed to update user" });
      }
      
      // Create activity record
      await storage.createActivity({
        userId: req.user?.id,
        action: "User Updated",
        details: `User ${updatedUser.username} was updated`,
        entityType: "user",
        entityId: updatedUser.id
      });
      
      // Remove password from response
      const { password, ...userWithoutPassword } = updatedUser;

      res.json(userWithoutPassword);
    } catch (error) {
      next(error);
    }
  });

  // Hard-delete a user stays admin-only — internal users can't remove accounts.
  app.delete("/api/users/:id", isAuthenticated, hasRole("admin"), async (req, res, next) => {
    try {
      const userId = parseInt(req.params.id);
      if (userId === req.user?.id) {
        return res.status(400).json({ message: "You can't delete your own account" });
      }
      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      const result = await storage.deleteUser(userId);
      if (!result.ok) {
        return res.status(409).json({
          message: `This user is still the primary owner of ${result.clientIds.length} client${result.clientIds.length === 1 ? "" : "s"}. Reassign or delete the client first.`,
          clientIds: result.clientIds,
        });
      }

      await storage.createActivity({
        userId: req.user?.id,
        action: "User Deleted",
        details: `Deleted user ${user.username}`,
        entityType: "user",
        entityId: userId,
      });

      res.sendStatus(204);
    } catch (err) { next(err); }
  });

  app.post("/api/users/:id/reset-password", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const userId = parseInt(req.params.id);

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const supplied = typeof req.body?.newPassword === "string" ? req.body.newPassword.trim() : "";
      let newPassword: string;
      if (supplied) {
        if (supplied.length < 8) {
          return res.status(400).json({ message: "Password must be at least 8 characters" });
        }
        newPassword = supplied;
      } else {
        newPassword = randomBytes(9).toString("base64url");
      }

      const updatedUser = await storage.updateUser(userId, {
        password: await hashPassword(newPassword),
        updatedAt: new Date()
      });

      if (!updatedUser) {
        return res.status(500).json({ message: "Failed to reset password" });
      }

      await storage.createActivity({
        userId: req.user?.id,
        action: "Password Reset",
        details: `Password reset for user ${user.username}`,
        entityType: "user",
        entityId: user.id
      });

      if (user.email) {
        sendPasswordResetEmail({
          to: user.email,
          name: user.name,
          temporaryPassword: newPassword,
        }).catch(() => {});
      }

      res.json({
        message: "Password has been reset",
        username: user.username,
        newPassword,
      });
    } catch (error) {
      next(error);
    }
  });

  // ── Password reset (link flow) ────────────────────────────────────────────

  const RESET_TOKEN_TTL_MIN = 60;

  // Issue a reset token for a user (shared between self-service + admin-sent).
  // Returns the plaintext token so the caller can build the URL.
  const issueResetToken = async (userId: number): Promise<string> => {
    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MIN * 60 * 1000);
    await storage.createPasswordResetToken(userId, tokenHash, expiresAt);
    return token;
  };

  // Public self-service. Always returns 200 (don't leak which emails exist).
  app.post("/api/auth/forgot-password", async (req, res, next) => {
    try {
      const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
      if (!email) return res.status(400).json({ message: "Email is required" });
      const user = await storage.getUserByEmail(email);
      if (user && user.status !== "disabled") {
        const token = await issueResetToken(user.id);
        const appUrl = process.env.APP_URL || `${req.protocol}://${req.get("host")}`;
        await sendPasswordResetLinkEmail({
          to: user.email,
          name: user.name,
          resetUrl: `${appUrl}/auth/reset?token=${encodeURIComponent(token)}`,
          expiresInMinutes: RESET_TOKEN_TTL_MIN,
        });
      }
      // Same response either way — avoids email enumeration.
      res.json({ ok: true });
    } catch (err) { next(err); }
  });

  // Public: consume a token + set a new password.
  app.post("/api/auth/reset-password", async (req, res, next) => {
    try {
      const token = typeof req.body?.token === "string" ? req.body.token : "";
      const newPassword = typeof req.body?.newPassword === "string" ? req.body.newPassword : "";
      if (!token) return res.status(400).json({ message: "Reset token is required" });
      if (newPassword.length < PASSWORD_MIN_LENGTH) {
        return res.status(400).json({ message: `Password must be at least ${PASSWORD_MIN_LENGTH} characters` });
      }
      const tokenHash = createHash("sha256").update(token).digest("hex");
      const row = await storage.findValidPasswordResetToken(tokenHash);
      if (!row) return res.status(400).json({ message: "This reset link is invalid or expired. Request a new one." });
      await storage.updateUser(row.userId, { password: await hashPassword(newPassword) });
      await storage.markPasswordResetTokenUsed(row.id);
      await storage.createActivity({
        userId: row.userId,
        action: "Password Reset",
        details: "Password changed via reset link",
        entityType: "user",
        entityId: row.userId,
      });
      res.json({ ok: true });
    } catch (err) { next(err); }
  });

  // Admin: send a reset link to a user (instead of generating a temp password).
  app.post("/api/users/:id/send-reset-link", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const userId = parseInt(req.params.id);
      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });
      if (!user.email) return res.status(400).json({ message: "User has no email on file" });
      const token = await issueResetToken(userId);
      const appUrl = process.env.APP_URL || `${req.protocol}://${req.get("host")}`;
      const emailSent = await sendPasswordResetLinkEmail({
        to: user.email,
        name: user.name,
        resetUrl: `${appUrl}/auth/reset?token=${encodeURIComponent(token)}`,
        expiresInMinutes: RESET_TOKEN_TTL_MIN,
      });
      await storage.createActivity({
        userId: req.user?.id,
        action: "Password Reset",
        details: `Reset link sent to ${user.email}`,
        entityType: "user",
        entityId: user.id,
      });
      res.json({ ok: true, emailSent, sentTo: user.email });
    } catch (err) { next(err); }
  });

  // ── Custom Pages ──────────────────────────────────────────────────────────

  // Public: get a published page by slug
  app.get("/api/pages/:slug", async (req, res, next) => {
    try {
      const page = await storage.getCustomPageBySlug(req.params.slug);
      if (!page || !page.isPublished) return res.status(404).json({ message: "Page not found" });
      res.json(page);
    } catch (err) { next(err); }
  });

  // Admin: list all pages
  app.get("/api/pages", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      res.json(await storage.getAllCustomPages());
    } catch (err) { next(err); }
  });

  // Admin: create page
  app.post("/api/pages", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const { title, slug, content, isPublished } = req.body;
      if (!title || !slug) return res.status(400).json({ message: "title and slug are required" });
      const cleanSlug = slug.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
      const page = await storage.createCustomPage({ title, slug: cleanSlug, content: content || "", isPublished: isPublished !== false });
      invalidateInitialDataCache();
      res.status(201).json(page);
    } catch (err) { next(err); }
  });

  // Admin: update page
  app.put("/api/pages/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const { title, slug, content, isPublished } = req.body;
      const cleanSlug = slug ? slug.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") : undefined;
      const updated = await storage.updateCustomPage(parseInt(req.params.id), { title, slug: cleanSlug, content, isPublished });
      if (!updated) return res.status(404).json({ message: "Page not found" });
      invalidateInitialDataCache();
      res.json(updated);
    } catch (err) { next(err); }
  });

  // Admin: delete page
  app.delete("/api/pages/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      await storage.deleteCustomPage(parseInt(req.params.id));
      invalidateInitialDataCache();
      res.sendStatus(204);
    } catch (err) { next(err); }
  });

  // ── Messages ──────────────────────────────────────────────────────────────

  // Admin: unread message count for current admin
  app.get("/api/messages/unread-count", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const count = await storage.getUnreadCountForAdmin(req.user!.id);
      res.json({ count });
    } catch (err) { next(err); }
  });

  // Admin: list all clients that have messages + unread counts
  app.get("/api/messages/clients", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const counts = await storage.getAllClientsWithMessageCounts(req.user!.id);
      const allClients = await storage.getAllClients();
      const result = counts.map(c => ({
        ...c,
        client: allClients.find(cl => cl.id === c.clientId) || null,
      }));
      res.json(result);
    } catch (err) { next(err); }
  });

  // Get messages for current client (or for clientId if admin)
  app.get("/api/messages", isAuthenticated, async (req, res, next) => {
    try {
      let clientId: number;
      if (req.user?.role === "admin") {
        if (!req.query.clientId) return res.status(400).json({ message: "clientId required" });
        clientId = parseInt(req.query.clientId as string);
        // Mark admin-received messages (from client) as read
        await storage.markMessagesReadForClient(clientId, req.user.id);
      } else {
        const client = await storage.getClientForUser(req.user!.id);
        if (!client) return res.status(404).json({ message: "Client profile not found" });
        clientId = client.id;
        await storage.markMessagesReadForClient(clientId, req.user!.id);
      }
      const msgs = await storage.getMessagesByClientId(clientId);
      res.json(msgs);
    } catch (err) { next(err); }
  });

  // Send a message
  app.post("/api/messages", isAuthenticated, async (req, res, next) => {
    try {
      const { content, clientId: bodyClientId } = req.body;
      if (!content?.trim()) return res.status(400).json({ message: "Content is required" });

      let clientId: number;
      if (req.user?.role === "admin") {
        if (!bodyClientId) return res.status(400).json({ message: "clientId required" });
        clientId = parseInt(bodyClientId);
      } else {
        const client = await storage.getClientForUser(req.user!.id);
        if (!client) return res.status(404).json({ message: "Client profile not found" });
        clientId = client.id;
      }

      const msg = await storage.createMessage({ clientId, senderUserId: req.user!.id, content: content.trim(), isRead: false });

      // If a client sent it, notify admins. If an admin sent it, notify
      // client contacts. Either direction keeps the conversation alive even
      // when the recipient isn't logged in.
      (async () => {
        try {
          const appUrl = process.env.APP_URL || "https://www.sdtechpros.com";
          const client = await storage.getClient(clientId);
          if (req.user?.role === "admin" || req.user?.role === "internal") {
            const emails = await collectClientContactEmails(clientId);
            if (emails.length > 0) {
              await sendAdminAlertEmail({
                to: emails,
                kind: "message",
                clientName: client?.name || "your account",
                title: "New message from your team",
                preview: content.trim().slice(0, 300),
                url: `${appUrl}/client/messages`,
              });
            }
          } else {
            const admins = await collectAdminEmails();
            if (admins.length > 0) {
              await sendAdminAlertEmail({
                to: admins,
                kind: "message",
                clientName: client?.name || "a client",
                title: `New message from ${client?.name || "a client"}`,
                preview: content.trim().slice(0, 300),
                url: `${appUrl}/admin/messages`,
              });
            }
          }
        } catch (e) { console.error("[email] message notify failed:", e); }
      })();

      res.status(201).json(msg);
    } catch (err) { next(err); }
  });

  // ── Milestones ────────────────────────────────────────────────────────────

  app.get("/api/projects/:projectId/milestones", isAuthenticated, async (req, res, next) => {
    try {
      const projectId = parseInt(req.params.projectId);
      if (req.user?.role !== "admin") {
        // Verify client owns this project
        const client = await storage.getClientForUser(req.user!.id);
        if (!client) return res.status(403).json({ message: "Forbidden" });
        const project = await storage.getProject(projectId);
        if (!project || project.clientId !== client.id) return res.status(403).json({ message: "Forbidden" });
      }
      const items = await storage.getMilestonesByProjectId(projectId);
      const engagement = await storage.getPostEngagement(items.map(m => m.id), req.user!.id);
      res.json(items.map(m => ({
        ...m,
        ...(engagement.get(m.id) ?? { likeCount: 0, commentCount: 0, likedByMe: false }),
      })));
    } catch (err) { next(err); }
  });

  app.post("/api/milestones", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const { projectId, title, notes, imagePaths, createdAt } = req.body;
      if (!projectId || !title) return res.status(400).json({ message: "projectId and title required" });
      // createdAt is optional — admins may backdate (or forward-date) a post
      // for events that happened before the record was added.
      const ts = createdAt ? new Date(createdAt) : undefined;
      if (ts && isNaN(ts.getTime())) {
        return res.status(400).json({ message: "Invalid createdAt" });
      }
      const milestone = await storage.createMilestone({
        projectId: parseInt(projectId),
        title,
        notes: notes || null,
        imagePaths: imagePaths ? JSON.stringify(imagePaths) : null,
        createdBy: req.user!.id,
        ...(ts ? { createdAt: ts } : {}),
      });

      // Fire-and-forget email to the client's contact roster. Non-blocking;
      // caller shouldn't wait on SMTP latency, and we swallow errors so a
      // failing Resend key doesn't fail the whole post.
      (async () => {
        try {
          const project = await storage.getProject(parseInt(projectId));
          if (!project) return;
          const emails = await collectClientContactEmails(project.clientId);
          if (emails.length === 0) return;
          const client = await storage.getClient(project.clientId);
          const appUrl = process.env.APP_URL || "https://www.sdtechpros.com";
          await sendTimelinePostEmail({
            to: emails,
            clientName: client?.name || "your account",
            projectName: project.name,
            title,
            body: notes || null,
            postUrl: `${appUrl}/client`,
          });
        } catch (e) { console.error("[email] timeline post notify failed:", e); }
      })();

      res.status(201).json(milestone);
    } catch (err) { next(err); }
  });

  app.put("/api/milestones/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const { title, notes, imagePaths, createdAt } = req.body;
      const ts = createdAt ? new Date(createdAt) : undefined;
      if (ts && isNaN(ts.getTime())) {
        return res.status(400).json({ message: "Invalid createdAt" });
      }
      const updated = await storage.updateMilestone(parseInt(req.params.id), {
        title,
        notes: notes || null,
        imagePaths: imagePaths ? JSON.stringify(imagePaths) : null,
        ...(ts ? { createdAt: ts } : {}),
      });
      if (!updated) return res.status(404).json({ message: "Milestone not found" });
      res.json(updated);
    } catch (err) { next(err); }
  });

  app.delete("/api/milestones/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      await storage.deleteMilestone(parseInt(req.params.id));
      res.sendStatus(204);
    } catch (err) { next(err); }
  });

  // Milestone image upload
  app.post("/api/milestones/image", isAuthenticated, hasAdminAccess, upload.single("image"), async (req, res, next) => {
    try {
      if (!req.file) return res.status(400).json({ message: "No file uploaded" });
      if (!(await verifyUploadedImage(req, res))) return;
      const relativePath = `/uploads/${req.file.filename}`;
      res.json({ url: relativePath });
    } catch (err) { next(err); }
  });

  // ── Project tasks (What's next) ───────────────────────────────────────────

  // Shared read-access check for a project. Admin = always; client = only if
  // the project belongs to their client record.
  const assertCanSeeProject = async (req: Request, projectId: number) => {
    const project = await storage.getProject(projectId);
    if (!project) return { ok: false as const, code: 404, msg: "Project not found" };
    if (req.user!.role === "admin") return { ok: true as const };
    const userClient = await storage.getClientForUser(req.user!.id);
    if (!userClient || userClient.id !== project.clientId) {
      return { ok: false as const, code: 403, msg: "Forbidden" };
    }
    return { ok: true as const };
  };

  app.get("/api/projects/:projectId/tasks", isAuthenticated, async (req, res, next) => {
    try {
      const projectId = parseInt(req.params.projectId);
      const access = await assertCanSeeProject(req, projectId);
      if (!access.ok) return res.status(access.code).json({ message: access.msg });
      const tasks = await storage.getProjectTasks(projectId);
      res.json(tasks);
    } catch (err) { next(err); }
  });

  // Client dashboard batch endpoint — all tasks across the viewer's projects.
  app.get("/api/tasks/client", isAuthenticated, async (req, res, next) => {
    try {
      let clientId: number;
      if (req.user!.role === "admin") {
        if (!req.query.clientId) return res.status(400).json({ message: "clientId required" });
        clientId = parseInt(req.query.clientId as string);
      } else {
        const userClient = await storage.getClientForUser(req.user!.id);
        if (!userClient) return res.status(404).json({ message: "Client profile not found" });
        clientId = userClient.id;
      }
      const tasks = await storage.getProjectTasksByClientId(clientId);
      res.json(tasks);
    } catch (err) { next(err); }
  });

  app.post("/api/projects/:projectId/tasks", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const projectId = parseInt(req.params.projectId);
      const project = await storage.getProject(projectId);
      if (!project) return res.status(404).json({ message: "Project not found" });
      const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
      if (!title) return res.status(400).json({ message: "Title required" });
      if (title.length > 500) return res.status(400).json({ message: "Title too long" });
      const description = typeof req.body?.description === "string" ? req.body.description.trim() : null;
      // Place new tasks at the bottom of the open list.
      const existing = await storage.getProjectTasks(projectId);
      const maxOrder = existing.reduce((acc, t) => (t.completedAt ? acc : Math.max(acc, t.order)), -1);
      const created = await storage.createProjectTask({
        projectId,
        title,
        description: description || null,
        order: maxOrder + 1,
        createdBy: req.user!.id,
      });
      res.status(201).json(created);
    } catch (err) { next(err); }
  });

  app.put("/api/tasks/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const id = parseInt(req.params.id);
      const patch: Partial<ProjectTask> = {};
      if (typeof req.body?.title === "string") {
        const t = req.body.title.trim();
        if (!t) return res.status(400).json({ message: "Title cannot be empty" });
        if (t.length > 500) return res.status(400).json({ message: "Title too long" });
        patch.title = t;
      }
      if (typeof req.body?.description === "string") {
        patch.description = req.body.description.trim() || null;
      } else if (req.body?.description === null) {
        patch.description = null;
      }
      if (typeof req.body?.order === "number") patch.order = req.body.order;
      if (typeof req.body?.completed === "boolean") {
        patch.completedAt = req.body.completed ? new Date() : null;
        patch.completedBy = req.body.completed ? req.user!.id : null;
      }
      const updated = await storage.updateProjectTask(id, patch);
      if (!updated) return res.status(404).json({ message: "Task not found" });
      res.json(updated);
    } catch (err) { next(err); }
  });

  app.delete("/api/tasks/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const id = parseInt(req.params.id);
      const deleted = await storage.deleteProjectTask(id);
      if (!deleted) return res.status(404).json({ message: "Task not found" });
      res.sendStatus(204);
    } catch (err) { next(err); }
  });

  // ── Post engagement (likes + comments) ────────────────────────────────────

  // Non-admin users may only touch milestones that belong to their client.
  const assertCanSeeMilestone = async (req: Request, milestoneId: number) => {
    const rows = await (storage as any).client`
      SELECT p.client_id AS "clientId"
      FROM milestones m
      JOIN projects p ON p.id = m.project_id
      WHERE m.id = ${milestoneId}
    `;
    if (rows.length === 0) return { ok: false as const, code: 404, msg: "Post not found" };
    const projectClientId = rows[0].clientId as number;
    if (req.user!.role === "admin") return { ok: true as const, clientId: projectClientId };
    const userClient = await storage.getClientForUser(req.user!.id);
    if (!userClient || userClient.id !== projectClientId) {
      return { ok: false as const, code: 403, msg: "Forbidden" };
    }
    return { ok: true as const, clientId: projectClientId };
  };

  app.post("/api/milestones/:id/like", isAuthenticated, async (req, res, next) => {
    try {
      const milestoneId = parseInt(req.params.id);
      const access = await assertCanSeeMilestone(req, milestoneId);
      if (!access.ok) return res.status(access.code).json({ message: access.msg });
      const result = await storage.togglePostLike(milestoneId, req.user!.id);
      res.json(result);
    } catch (err) { next(err); }
  });

  app.get("/api/milestones/:id/comments", isAuthenticated, async (req, res, next) => {
    try {
      const milestoneId = parseInt(req.params.id);
      const access = await assertCanSeeMilestone(req, milestoneId);
      if (!access.ok) return res.status(access.code).json({ message: access.msg });
      const comments = await storage.getPostComments(milestoneId);
      res.json(comments);
    } catch (err) { next(err); }
  });

  app.post("/api/milestones/:id/comments", isAuthenticated, async (req, res, next) => {
    try {
      const milestoneId = parseInt(req.params.id);
      const access = await assertCanSeeMilestone(req, milestoneId);
      if (!access.ok) return res.status(access.code).json({ message: access.msg });
      const content = typeof req.body?.content === "string" ? req.body.content.trim() : "";
      if (!content) return res.status(400).json({ message: "Comment cannot be empty" });
      if (content.length > 2000) return res.status(400).json({ message: "Comment too long" });
      const created = await storage.createPostComment({
        milestoneId,
        userId: req.user!.id,
        content,
      });
      res.status(201).json(created);
    } catch (err) { next(err); }
  });

  app.delete("/api/comments/:id", isAuthenticated, async (req, res, next) => {
    try {
      const commentId = parseInt(req.params.id);
      // Read comment first so we can authorize: author OR admin.
      const [row] = await (storage as any).client`
        SELECT id, user_id AS "userId", milestone_id AS "milestoneId"
        FROM post_comments WHERE id = ${commentId}
      `;
      if (!row) return res.status(404).json({ message: "Comment not found" });
      if (req.user!.role !== "admin" && row.userId !== req.user!.id) {
        return res.status(403).json({ message: "You can only delete your own comments" });
      }
      await storage.deletePostComment(commentId);
      res.sendStatus(204);
    } catch (err) { next(err); }
  });

  // ── Client Notes ──────────────────────────────────────────────────────────

  app.get("/api/client-notes", isAuthenticated, async (req, res, next) => {
    try {
      let clientId: number;
      if (req.user?.role === "admin") {
        if (!req.query.clientId) return res.status(400).json({ message: "clientId required" });
        clientId = parseInt(req.query.clientId as string);
      } else {
        const client = await storage.getClientForUser(req.user!.id);
        if (!client) return res.status(404).json({ message: "Client profile not found" });
        clientId = client.id;
      }
      const notes = await storage.getClientNotesByClientId(clientId);
      // Decrypt the `isSecret` values inside fields before handing them to
      // the authenticated user. Non-secret fields pass through unchanged.
      const materialized = notes.map(n => ({
        ...n,
        fields: n.fields ? JSON.stringify(decryptFieldsArray(n.fields)) : null,
      }));
      res.json(materialized);
    } catch (err) { next(err); }
  });

  app.post("/api/client-notes", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const { clientId, title, content, isPinned, isPrintable, category, fields } = req.body;
      if (!clientId || !title) return res.status(400).json({ message: "clientId and title are required" });
      const hasBody = (typeof content === "string" && content.trim().length > 0)
        || (Array.isArray(fields) && fields.length > 0);
      if (!hasBody) return res.status(400).json({ message: "Either content or at least one field is required" });
      const encryptedFields = Array.isArray(fields) && fields.length > 0
        ? JSON.stringify(encryptFieldsArray(fields))
        : null;
      const note = await storage.createClientNote({
        clientId: parseInt(clientId),
        title,
        content: content ?? "",
        category: category ?? "general",
        fields: encryptedFields,
        isPinned: !!isPinned,
        isPrintable: !!isPrintable,
        createdBy: req.user!.id,
      });
      res.status(201).json(note);
    } catch (err) { next(err); }
  });

  app.put("/api/client-notes/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const { title, content, isPinned, isPrintable, category, fields } = req.body;
      const encryptedFields = Array.isArray(fields) && fields.length > 0
        ? JSON.stringify(encryptFieldsArray(fields))
        : null;
      const updated = await storage.updateClientNote(parseInt(req.params.id), {
        title,
        content: content ?? "",
        category: category ?? "general",
        fields: encryptedFields,
        isPinned: !!isPinned,
        isPrintable: !!isPrintable,
      });
      if (!updated) return res.status(404).json({ message: "Note not found" });
      res.json(updated);
    } catch (err) { next(err); }
  });

  app.delete("/api/client-notes/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      await storage.deleteClientNote(parseInt(req.params.id));
      res.sendStatus(204);
    } catch (err) { next(err); }
  });

  // ── Client team members (sub-users) ───────────────────────────────────────

  // Helper: can the current user manage members of this client?
  // Primary owner OR admin.
  const canManageMembers = async (req: Request, clientId: number): Promise<boolean> => {
    if (!req.user) return false;
    if (req.user.role === "admin") return true;
    const c = await storage.getClient(clientId);
    return !!c && c.userId === req.user.id;
  };

  app.get("/api/clients/:id/members", isAuthenticated, async (req, res, next) => {
    try {
      const clientId = parseInt(req.params.id);
      const current = await storage.getClientForUser(req.user!.id);
      if (req.user!.role !== "admin" && (!current || current.id !== clientId)) {
        return res.status(403).json({ message: "Forbidden" });
      }
      const [client, members] = await Promise.all([
        storage.getClient(clientId),
        storage.getClientMembers(clientId),
      ]);
      if (!client) return res.status(404).json({ message: "Client not found" });
      const safe = members.map(({ password, ...u }) => ({
        ...u,
        isPrimary: client.userId === u.id,
      }));
      res.json(safe);
    } catch (err) { next(err); }
  });

  app.post("/api/clients/:id/members", isAuthenticated, async (req, res, next) => {
    try {
      const clientId = parseInt(req.params.id);
      if (!(await canManageMembers(req, clientId))) {
        return res.status(403).json({ message: "Only the primary user or an admin can add team members" });
      }

      const { name, email } = req.body as { name?: string; email?: string };
      if (!name?.trim() || !email?.trim()) {
        return res.status(400).json({ message: "Name and email are required" });
      }

      const existingEmail = await storage.getUserByEmail(email);
      if (existingEmail) return res.status(400).json({ message: "A user with that email already exists" });

      // Generate a username similar to create-login flow
      const baseUsername = name.toLowerCase().replace(/[^a-z0-9]/g, ".")
        .replace(/\.+/g, ".").replace(/^\.|\.$/g, "")
        || email.split("@")[0];
      let username = baseUsername;
      let suffix = 1;
      while (await storage.getUserByUsername(username)) {
        username = `${baseUsername}${suffix++}`;
      }

      const tempPassword = randomBytes(9).toString("base64url");
      const newUser = await storage.createUser({
        username,
        password: await hashPassword(tempPassword),
        name,
        email,
        role: "client",
      });
      // Set client_id separately since InsertUser doesn't include it as required.
      await storage.updateUser(newUser.id, { clientId });

      await storage.createActivity({
        userId: req.user?.id,
        action: "Team Member Added",
        details: `Added team member ${username} to client ${clientId}`,
        entityType: "client",
        entityId: clientId,
      });

      // Await so the admin UI can tell the primary whether the email landed.
      const emailSent = await sendNewAccountEmail({ to: email, name, username, temporaryPassword: tempPassword });

      res.status(201).json({ username, tempPassword, userId: newUser.id, emailSent });
    } catch (err) { next(err); }
  });

  app.delete("/api/clients/:id/members/:userId", isAuthenticated, async (req, res, next) => {
    try {
      const clientId = parseInt(req.params.id);
      const userId = parseInt(req.params.userId);
      if (!(await canManageMembers(req, clientId))) {
        return res.status(403).json({ message: "Only the primary user or an admin can remove team members" });
      }
      const client = await storage.getClient(clientId);
      if (!client) return res.status(404).json({ message: "Client not found" });
      if (client.userId === userId) {
        return res.status(400).json({ message: "Cannot remove the primary user. Reassign the primary first." });
      }
      const target = await storage.getUser(userId);
      if (!target || target.clientId !== clientId) {
        return res.status(404).json({ message: "Member not found on this client" });
      }
      // Soft disconnect — unlink the user from the client but preserve the row.
      await storage.updateUser(userId, { clientId: null, status: "disabled" });
      await storage.createActivity({
        userId: req.user?.id,
        action: "Team Member Removed",
        details: `Removed team member ${target.username} from client ${clientId}`,
        entityType: "client",
        entityId: clientId,
      });
      res.sendStatus(204);
    } catch (err) { next(err); }
  });

  // Create a login account for an existing client
  app.post("/api/clients/:id/create-login", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const clientId = parseInt(req.params.id);
      const client = await storage.getClient(clientId);
      if (!client) return res.status(404).json({ message: "Client not found" });
      if (client.userId) return res.status(400).json({ message: "Client already has a login" });
      if (!client.email) return res.status(400).json({ message: "Client has no email address" });

      // Generate username from name or email
      const baseUsername = client.name
        .toLowerCase().replace(/[^a-z0-9]/g, ".")
        .replace(/\.+/g, ".").replace(/^\.|\.$/, "")
        || client.email.split("@")[0];

      // Ensure username is unique
      let username = baseUsername;
      let suffix = 1;
      while (await storage.getUserByUsername(username)) {
        username = `${baseUsername}${suffix++}`;
      }

      // 12-char URL-safe random password from a CSPRNG.
      const tempPassword = randomBytes(9).toString("base64url");
      const hashedPassword = await hashPassword(tempPassword);

      const newUser = await storage.createUser({
        username,
        password: hashedPassword,
        name: client.name,
        email: client.email,
        role: "client",
      });

      await storage.updateClient(clientId, { userId: newUser.id });
      // Also link the user → client so sub-user logic keeps a consistent invariant.
      await storage.updateUser(newUser.id, { clientId });

      const emailSent = await sendNewAccountEmail({
        to: client.email,
        name: client.name,
        username,
        temporaryPassword: tempPassword,
      });

      res.json({ username, tempPassword, userId: newUser.id, emailSent });
    } catch (error) {
      next(error);
    }
  });

  // ── Helpers for email notifications ─────────────────────────────────────

  async function collectClientContactEmails(clientId: number): Promise<string[]> {
    // Owner + sub-users + the client-record contact email. Dedupe case-insensitively.
    const client = await storage.getClient(clientId).catch(() => null);
    const members = await storage.getClientMembers(clientId).catch(() => []);
    const emails = new Set<string>();
    if (client?.email) emails.add(client.email.toLowerCase());
    for (const m of members) {
      if (m.email && m.status !== "disabled") emails.add(m.email.toLowerCase());
    }
    return Array.from(emails);
  }

  async function collectAdminEmails(): Promise<string[]> {
    const all = await storage.getAllUsers().catch(() => []);
    return all
      .filter(u => (u.role === "admin" || u.role === "internal") && u.status !== "disabled" && u.email)
      .map(u => u.email);
  }

  // ── Tickets ─────────────────────────────────────────────────────────────

  app.get("/api/tickets", isAuthenticated, async (req, res, next) => {
    try {
      if (req.user?.role === "admin" || req.user?.role === "internal") {
        return res.json(await storage.getAllTickets());
      }
      const client = await storage.getClientForUser(req.user!.id);
      if (!client) return res.status(404).json({ message: "Client profile not found" });
      res.json(await storage.getTicketsByClient(client.id));
    } catch (err) { next(err); }
  });

  app.post("/api/tickets", isAuthenticated, async (req, res, next) => {
    try {
      const { title, description, category, priority, location, clientId: bodyClientId } = req.body;
      if (!title?.trim()) return res.status(400).json({ message: "Title is required" });

      let clientId: number;
      if (req.user?.role === "admin" || req.user?.role === "internal") {
        if (!bodyClientId) return res.status(400).json({ message: "clientId required" });
        clientId = parseInt(bodyClientId);
      } else {
        const client = await storage.getClientForUser(req.user!.id);
        if (!client) return res.status(404).json({ message: "Client profile not found" });
        clientId = client.id;
      }

      const ticket = await storage.createTicket({
        clientId,
        title: title.trim(),
        description: (description || "").trim(),
        category: category || "support",
        priority: priority || "normal",
        status: "new",
        location: location || null,
        createdBy: req.user!.id,
      });

      // Notify admins when a client opens a ticket; notify client when an
      // admin opens one on their behalf.
      (async () => {
        try {
          const appUrl = process.env.APP_URL || "https://www.sdtechpros.com";
          const client = await storage.getClient(clientId);
          if (req.user?.role === "client") {
            const admins = await collectAdminEmails();
            if (admins.length > 0) {
              await sendAdminAlertEmail({
                to: admins, kind: "ticket",
                clientName: client?.name || "a client",
                title: `${priority === "urgent" ? "[URGENT] " : ""}${ticket.title}`,
                preview: (description || "").slice(0, 400),
                url: `${appUrl}/admin/tickets/${ticket.id}`,
              });
            }
          } else {
            const emails = await collectClientContactEmails(clientId);
            if (emails.length > 0) {
              await sendAdminAlertEmail({
                to: emails, kind: "ticket",
                clientName: client?.name || "your account",
                title: ticket.title,
                preview: (description || "").slice(0, 400),
                url: `${appUrl}/client/tickets/${ticket.id}`,
              });
            }
          }
        } catch (e) { console.error("[email] ticket notify failed:", e); }
      })();

      res.status(201).json(ticket);
    } catch (err) { next(err); }
  });

  app.get("/api/tickets/:id", isAuthenticated, async (req, res, next) => {
    try {
      const ticket = await storage.getTicket(parseInt(req.params.id));
      if (!ticket) return res.status(404).json({ message: "Ticket not found" });
      if (req.user?.role === "client") {
        const client = await storage.getClientForUser(req.user.id);
        if (!client || client.id !== ticket.clientId) return res.status(403).json({ message: "Forbidden" });
      }
      const comments = await storage.getTicketComments(ticket.id);
      res.json({ ...ticket, comments });
    } catch (err) { next(err); }
  });

  app.put("/api/tickets/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const existing = await storage.getTicket(parseInt(req.params.id));
      if (!existing) return res.status(404).json({ message: "Ticket not found" });

      const { title, description, category, priority, status, location, assignedTo, projectId } = req.body;
      const patch: any = {};
      if (title !== undefined) patch.title = title;
      if (description !== undefined) patch.description = description;
      if (category !== undefined) patch.category = category;
      if (priority !== undefined) patch.priority = priority;
      if (status !== undefined) {
        patch.status = status;
        if (status === "resolved" || status === "closed") patch.resolvedAt = new Date();
      }
      if (location !== undefined) patch.location = location;
      if (assignedTo !== undefined) patch.assignedTo = assignedTo;
      if (projectId !== undefined) patch.projectId = projectId;

      const updated = await storage.updateTicket(existing.id, patch);

      // Email client when status changes.
      if (patch.status && patch.status !== existing.status) {
        (async () => {
          try {
            const emails = await collectClientContactEmails(existing.clientId);
            if (emails.length > 0) {
              const appUrl = process.env.APP_URL || "https://www.sdtechpros.com";
              await sendTicketStatusEmail({
                to: emails,
                ticketTitle: updated?.title || existing.title,
                oldStatus: existing.status,
                newStatus: patch.status,
                url: `${appUrl}/client/tickets/${existing.id}`,
              });
            }
          } catch (e) { console.error("[email] ticket status notify failed:", e); }
        })();
      }
      res.json(updated);
    } catch (err) { next(err); }
  });

  app.delete("/api/tickets/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      await storage.deleteTicket(parseInt(req.params.id));
      res.sendStatus(204);
    } catch (err) { next(err); }
  });

  app.post("/api/tickets/:id/comments", isAuthenticated, async (req, res, next) => {
    try {
      const ticket = await storage.getTicket(parseInt(req.params.id));
      if (!ticket) return res.status(404).json({ message: "Ticket not found" });
      if (req.user?.role === "client") {
        const client = await storage.getClientForUser(req.user.id);
        if (!client || client.id !== ticket.clientId) return res.status(403).json({ message: "Forbidden" });
      }
      const { content } = req.body;
      if (!content?.trim()) return res.status(400).json({ message: "Content required" });
      const comment = await storage.createTicketComment({ ticketId: ticket.id, userId: req.user!.id, content: content.trim() });
      res.status(201).json(comment);
    } catch (err) { next(err); }
  });

  // ── Appointments ────────────────────────────────────────────────────────

  app.get("/api/appointments", isAuthenticated, async (req, res, next) => {
    try {
      if (req.user?.role === "admin" || req.user?.role === "internal") {
        return res.json(await storage.getAllAppointments());
      }
      const client = await storage.getClientForUser(req.user!.id);
      if (!client) return res.status(404).json({ message: "Client profile not found" });
      res.json(await storage.getAppointmentsByClient(client.id));
    } catch (err) { next(err); }
  });

  app.post("/api/appointments", isAuthenticated, async (req, res, next) => {
    try {
      const { title, notes, location, scheduledStart, scheduledEnd, clientId: bodyClientId, projectId, ticketId, assignedTo } = req.body;
      if (!title?.trim() || !scheduledStart || !scheduledEnd) {
        return res.status(400).json({ message: "title, scheduledStart, scheduledEnd required" });
      }
      const start = new Date(scheduledStart);
      const end = new Date(scheduledEnd);
      if (isNaN(start.getTime()) || isNaN(end.getTime())) {
        return res.status(400).json({ message: "Invalid date" });
      }
      if (end <= start) return res.status(400).json({ message: "End must be after start" });

      let clientId: number;
      let status = "requested";
      if (req.user?.role === "admin" || req.user?.role === "internal") {
        if (!bodyClientId) return res.status(400).json({ message: "clientId required" });
        clientId = parseInt(bodyClientId);
        status = "confirmed";
      } else {
        const client = await storage.getClientForUser(req.user!.id);
        if (!client) return res.status(404).json({ message: "Client profile not found" });
        clientId = client.id;
      }

      const appt = await storage.createAppointment({
        clientId,
        title: title.trim(),
        notes: notes || null,
        location: location || null,
        scheduledStart: start,
        scheduledEnd: end,
        status,
        projectId: projectId || null,
        ticketId: ticketId || null,
        assignedTo: assignedTo || null,
        createdBy: req.user!.id,
      });

      // Notify the other side.
      (async () => {
        try {
          const appUrl = process.env.APP_URL || "https://www.sdtechpros.com";
          const client = await storage.getClient(clientId);
          if (req.user?.role === "client") {
            const admins = await collectAdminEmails();
            if (admins.length > 0) {
              await sendAdminAlertEmail({
                to: admins, kind: "appointment",
                clientName: client?.name || "a client",
                title: appt.title,
                preview: `${start.toLocaleString()} → ${end.toLocaleString()}${location ? ` · ${location}` : ""}`,
                url: `${appUrl}/admin/appointments`,
              });
            }
          } else {
            const emails = await collectClientContactEmails(clientId);
            if (emails.length > 0) {
              await sendAppointmentEmail({
                to: emails,
                title: appt.title,
                whenLabel: `${start.toLocaleString()} – ${end.toLocaleString()}`,
                location: location || null,
                status: "confirmed",
                url: `${appUrl}/client/appointments`,
              });
            }
          }
        } catch (e) { console.error("[email] appointment notify failed:", e); }
      })();

      res.status(201).json(appt);
    } catch (err) { next(err); }
  });

  app.put("/api/appointments/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const existing = await storage.getAppointment(parseInt(req.params.id));
      if (!existing) return res.status(404).json({ message: "Appointment not found" });
      const patch: any = {};
      const { title, notes, location, scheduledStart, scheduledEnd, status, assignedTo } = req.body;
      if (title !== undefined) patch.title = title;
      if (notes !== undefined) patch.notes = notes;
      if (location !== undefined) patch.location = location;
      if (scheduledStart !== undefined) patch.scheduledStart = new Date(scheduledStart);
      if (scheduledEnd !== undefined) patch.scheduledEnd = new Date(scheduledEnd);
      if (status !== undefined) patch.status = status;
      if (assignedTo !== undefined) patch.assignedTo = assignedTo;
      const updated = await storage.updateAppointment(existing.id, patch);

      if (patch.status && patch.status !== existing.status) {
        (async () => {
          try {
            const emails = await collectClientContactEmails(existing.clientId);
            if (emails.length > 0) {
              const appUrl = process.env.APP_URL || "https://www.sdtechpros.com";
              await sendAppointmentEmail({
                to: emails,
                title: updated?.title || existing.title,
                whenLabel: `${(updated?.scheduledStart ?? existing.scheduledStart).toLocaleString()} – ${(updated?.scheduledEnd ?? existing.scheduledEnd).toLocaleString()}`,
                location: updated?.location ?? existing.location,
                status: patch.status,
                url: `${appUrl}/client/appointments`,
              });
            }
          } catch (e) { console.error("[email] appointment status notify failed:", e); }
        })();
      }
      res.json(updated);
    } catch (err) { next(err); }
  });

  app.delete("/api/appointments/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      await storage.deleteAppointment(parseInt(req.params.id));
      res.sendStatus(204);
    } catch (err) { next(err); }
  });

  // ── Assets (equipment inventory) ────────────────────────────────────────

  app.get("/api/assets", isAuthenticated, async (req, res, next) => {
    try {
      const qClientId = req.query.clientId ? parseInt(String(req.query.clientId)) : null;
      if (req.user?.role === "admin" || req.user?.role === "internal") {
        if (qClientId) return res.json(await storage.getAssetsByClient(qClientId));
        return res.json([]); // admin must pick a client
      }
      const client = await storage.getClientForUser(req.user!.id);
      if (!client) return res.status(404).json({ message: "Client profile not found" });
      res.json(await storage.getAssetsByClient(client.id));
    } catch (err) { next(err); }
  });

  app.post("/api/assets", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const { clientId, category, name, manufacturer, model, serialNumber, firmware, location, installedAt, warrantyExpiresAt, notes } = req.body;
      if (!clientId || !name?.trim()) return res.status(400).json({ message: "clientId and name required" });
      const asset = await storage.createAsset({
        clientId: parseInt(clientId),
        category: category || "other",
        name: name.trim(),
        manufacturer: manufacturer || null,
        model: model || null,
        serialNumber: serialNumber || null,
        firmware: firmware || null,
        location: location || null,
        installedAt: installedAt ? new Date(installedAt) : null,
        warrantyExpiresAt: warrantyExpiresAt ? new Date(warrantyExpiresAt) : null,
        notes: notes || null,
        createdBy: req.user!.id,
      });
      res.status(201).json(asset);
    } catch (err) { next(err); }
  });

  app.put("/api/assets/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const patch: any = { ...req.body };
      if (patch.installedAt) patch.installedAt = new Date(patch.installedAt);
      if (patch.warrantyExpiresAt) patch.warrantyExpiresAt = new Date(patch.warrantyExpiresAt);
      const updated = await storage.updateAsset(parseInt(req.params.id), patch);
      if (!updated) return res.status(404).json({ message: "Asset not found" });
      res.json(updated);
    } catch (err) { next(err); }
  });

  app.delete("/api/assets/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      await storage.deleteAsset(parseInt(req.params.id));
      res.sendStatus(204);
    } catch (err) { next(err); }
  });

  // ── Service plans ───────────────────────────────────────────────────────

  app.get("/api/service-plans", isAuthenticated, async (req, res, next) => {
    try {
      const activeOnly = req.user?.role === "client";
      res.json(await storage.getAllServicePlans(activeOnly));
    } catch (err) { next(err); }
  });

  app.post("/api/service-plans", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const { name, description, monthlyPrice, includedHours, features, isActive } = req.body;
      if (!name?.trim()) return res.status(400).json({ message: "Name required" });
      const plan = await storage.createServicePlan({
        name: name.trim(),
        description: description || null,
        monthlyPrice: Number(monthlyPrice) || 0,
        includedHours: includedHours != null ? Number(includedHours) : null,
        features: features ? (typeof features === "string" ? features : JSON.stringify(features)) : null,
        isActive: isActive !== false,
      });
      try { await syncPlanToStripe(plan); } catch (e) { console.error("[stripe] sync on create failed", e); }
      const refreshed = await storage.getServicePlan(plan.id);
      res.status(201).json(refreshed || plan);
    } catch (err) { next(err); }
  });

  app.put("/api/service-plans/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const patch: any = { ...req.body };
      if (patch.features && typeof patch.features !== "string") patch.features = JSON.stringify(patch.features);
      // Never let the client overwrite Stripe-owned linkage fields.
      delete patch.stripeProductId;
      delete patch.stripePriceId;
      const updated = await storage.updateServicePlan(parseInt(req.params.id), patch);
      if (!updated) return res.status(404).json({ message: "Plan not found" });
      try { await syncPlanToStripe(updated); } catch (e) { console.error("[stripe] sync on update failed", e); }
      const refreshed = await storage.getServicePlan(updated.id);
      res.json(refreshed || updated);
    } catch (err) { next(err); }
  });

  app.delete("/api/service-plans/:id", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const plan = await storage.getServicePlan(parseInt(req.params.id));
      if (plan) { try { await archivePlanInStripe(plan); } catch (e) { console.error("[stripe] archive failed", e); } }
      await storage.deleteServicePlan(parseInt(req.params.id));
      res.sendStatus(204);
    } catch (err) { next(err); }
  });

  // Per-client plan assignment.
  app.get("/api/clients/:id/plan", isAuthenticated, async (req, res, next) => {
    try {
      const clientId = parseInt(req.params.id);
      if (req.user?.role === "client") {
        const client = await storage.getClientForUser(req.user.id);
        if (!client || client.id !== clientId) return res.status(403).json({ message: "Forbidden" });
      }
      const plan = await storage.getClientPlan(clientId);
      res.json(plan || null);
    } catch (err) { next(err); }
  });

  // The client's own plan — convenience endpoint. Avoids the client needing
  // to know its own clientId.
  app.get("/api/my/plan", isAuthenticated, async (req, res, next) => {
    try {
      const client = await storage.getClientForUser(req.user!.id);
      if (!client) return res.json(null);
      const plan = await storage.getClientPlan(client.id);
      res.json(plan || null);
    } catch (err) { next(err); }
  });

  app.post("/api/clients/:id/plan", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const { planId } = req.body;
      if (!planId) return res.status(400).json({ message: "planId required" });
      const clientId = parseInt(req.params.id);
      // If there was already an active plan with a live Stripe subscription,
      // cancel it in Stripe so we don't leave an orphaned billing cycle.
      const existing = await storage.getClientPlan(clientId);
      if (existing?.stripeSubscriptionId && stripe) {
        try { await stripe.subscriptions.cancel(existing.stripeSubscriptionId); }
        catch (e) { console.error("[stripe] cancel previous sub failed", e); }
      }
      const assigned = await storage.assignClientPlan(clientId, parseInt(planId));
      res.status(201).json(assigned);
    } catch (err) { next(err); }
  });

  // Client self-service: let a client pick/switch their own plan.
  // Mirrors POST /api/clients/:id/plan but scoped to the signed-in user's
  // client, with no admin requirement. Chosen plan must be active.
  app.post("/api/my/plan", isAuthenticated, async (req, res, next) => {
    try {
      if (req.user!.role !== "client") return res.status(403).json({ message: "Clients only" });
      const { planId } = req.body;
      if (!planId) return res.status(400).json({ message: "planId required" });
      const client = await storage.getClientForUser(req.user!.id);
      if (!client) return res.status(404).json({ message: "No client record" });
      const plan = await storage.getServicePlan(parseInt(planId));
      if (!plan || !plan.isActive) return res.status(400).json({ message: "Plan unavailable" });
      // Same cleanup as the admin path: kill any existing Stripe sub before
      // the local row is replaced.
      const existing = await storage.getClientPlan(client.id);
      if (existing?.stripeSubscriptionId && stripe) {
        try { await stripe.subscriptions.cancel(existing.stripeSubscriptionId); }
        catch (e) { console.error("[stripe] cancel previous sub failed", e); }
      }
      const assigned = await storage.assignClientPlan(client.id, plan.id);
      res.status(201).json(assigned);
    } catch (err) { next(err); }
  });

  app.delete("/api/clients/:id/plan", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const plan = await storage.getClientPlan(parseInt(req.params.id));
      if (plan) {
        if (plan.stripeSubscriptionId && stripe) {
          try { await stripe.subscriptions.cancel(plan.stripeSubscriptionId); }
          catch (e) { console.error("[stripe] cancel sub failed", e); }
        }
        await storage.cancelClientPlan(plan.id);
      }
      res.sendStatus(204);
    } catch (err) { next(err); }
  });

  // ── Stripe ──────────────────────────────────────────────────────────────
  // All Stripe endpoints 503 when STRIPE_SECRET_KEY isn't configured so the
  // UI can gracefully render a "payments unavailable" state.

  const requireStripeEnabled = (_req: Request, res: Response, next: NextFunction) => {
    if (!stripeEnabled) return res.status(503).json({ message: "Payments are not configured" });
    next();
  };

  // Publishable key + capability flag — safe to serve to any authenticated
  // user. We don't expose it to anonymous users since Stripe isn't used on
  // any public page.
  app.get("/api/stripe/config", isAuthenticated, (_req, res) => {
    res.json({
      enabled: stripeEnabled,
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || null,
    });
  });

  // Returns the signed-in client's billing snapshot: card on file, invoice
  // history, subscription state. Admins can also hit /api/stripe/billing?clientId=N.
  app.get("/api/stripe/billing", isAuthenticated, requireStripeEnabled, async (req, res, next) => {
    try {
      let client;
      if (req.user!.role === "client") {
        client = await storage.getClientForUser(req.user!.id);
      } else {
        const idParam = req.query.clientId;
        if (!idParam) return res.status(400).json({ message: "clientId required" });
        client = await storage.getClient(parseInt(String(idParam)));
      }
      if (!client) return res.status(404).json({ message: "Client not found" });
      const [paymentMethod, invoices, planRow] = await Promise.all([
        getDefaultPaymentMethod(client),
        listCustomerInvoices(client),
        storage.getClientPlan(client.id),
      ]);
      res.json({
        hasCustomer: !!client.stripeCustomerId,
        paymentMethod,
        invoices,
        subscription: planRow ? {
          clientPlanId: planRow.id,
          stripeSubscriptionId: planRow.stripeSubscriptionId,
          stripeStatus: planRow.stripeStatus,
          currentPeriodEnd: planRow.currentPeriodEnd,
          cancelAtPeriodEnd: planRow.cancelAtPeriodEnd,
          plan: planRow.plan,
        } : null,
      });
    } catch (err) { next(err); }
  });

  // Create a SetupIntent so the client can enter a card via Stripe Elements.
  // The client's Stripe Customer is created on-demand if it doesn't exist.
  app.post("/api/stripe/setup-intent", isAuthenticated, requireStripeEnabled, async (req, res, next) => {
    try {
      let client;
      if (req.user!.role === "client") {
        client = await storage.getClientForUser(req.user!.id);
      } else {
        const idParam = req.body?.clientId;
        if (!idParam) return res.status(400).json({ message: "clientId required" });
        client = await storage.getClient(parseInt(String(idParam)));
      }
      if (!client) return res.status(404).json({ message: "Client not found" });
      const result = await createSetupIntent(client);
      res.json(result);
    } catch (err) { next(err); }
  });

  // After the SetupIntent succeeds the frontend calls this with the
  // resulting payment_method ID so we can set it as the customer's default.
  app.post("/api/stripe/set-default-payment-method", isAuthenticated, requireStripeEnabled, async (req, res, next) => {
    try {
      const { paymentMethodId } = req.body;
      if (!paymentMethodId) return res.status(400).json({ message: "paymentMethodId required" });
      let client;
      if (req.user!.role === "client") {
        client = await storage.getClientForUser(req.user!.id);
      } else {
        client = await storage.getClient(parseInt(String(req.body.clientId)));
      }
      if (!client) return res.status(404).json({ message: "Client not found" });
      await setDefaultPaymentMethod(client, paymentMethodId);
      // If the client has an active subscription without a default PM yet
      // (payment_behavior: default_incomplete), attach this one to it so the
      // open invoice can be paid immediately.
      const activePlan = await storage.getClientPlan(client.id);
      if (activePlan?.stripeSubscriptionId && stripe) {
        try {
          await stripe.subscriptions.update(activePlan.stripeSubscriptionId, {
            default_payment_method: paymentMethodId,
          });
        } catch (e) { console.error("[stripe] attach PM to sub failed", e); }
      }
      res.json({ ok: true });
    } catch (err) { next(err); }
  });

  // Remove the card on file (turns off autopay). Any active subscription
  // stays alive but will fail on next renewal unless a new card is added.
  app.post("/api/stripe/remove-payment-method", isAuthenticated, requireStripeEnabled, async (req, res, next) => {
    try {
      let client;
      if (req.user!.role === "client") {
        client = await storage.getClientForUser(req.user!.id);
      } else {
        client = await storage.getClient(parseInt(String(req.body.clientId)));
      }
      if (!client) return res.status(404).json({ message: "Client not found" });
      await detachPaymentMethod(client);
      res.json({ ok: true });
    } catch (err) { next(err); }
  });

  // Start billing on the active plan. Must have an assigned plan already —
  // admin does that via POST /api/clients/:id/plan. If a card is on file
  // the first invoice is paid immediately; otherwise the subscription
  // comes up in 'incomplete' state until the client adds one.
  app.post("/api/stripe/subscribe", isAuthenticated, requireStripeEnabled, async (req, res, next) => {
    try {
      let client;
      if (req.user!.role === "client") {
        client = await storage.getClientForUser(req.user!.id);
      } else {
        client = await storage.getClient(parseInt(String(req.body.clientId)));
      }
      if (!client) return res.status(404).json({ message: "Client not found" });
      const planRow = await storage.getClientPlan(client.id);
      if (!planRow) return res.status(400).json({ message: "No plan assigned" });
      const sub = await createOrGetSubscription({
        client,
        plan: planRow.plan,
        clientPlanId: planRow.id,
      });
      res.json({
        subscriptionId: sub.id,
        status: sub.status,
        clientSecret: ((sub as any).latest_invoice?.payment_intent?.client_secret) || null,
      });
    } catch (err) { next(err); }
  });

  // Cancel at period end (client keeps access until the paid-through date).
  app.post("/api/stripe/cancel", isAuthenticated, requireStripeEnabled, async (req, res, next) => {
    try {
      let client;
      if (req.user!.role === "client") {
        client = await storage.getClientForUser(req.user!.id);
      } else {
        client = await storage.getClient(parseInt(String(req.body.clientId)));
      }
      if (!client) return res.status(404).json({ message: "Client not found" });
      const planRow = await storage.getClientPlan(client.id);
      if (!planRow?.stripeSubscriptionId) return res.status(400).json({ message: "No active subscription" });
      const sub = await cancelSubscriptionAtPeriodEnd(planRow.stripeSubscriptionId);
      res.json({ status: sub.status, cancelAtPeriodEnd: sub.cancel_at_period_end });
    } catch (err) { next(err); }
  });

  // Undo a pending cancellation.
  app.post("/api/stripe/resume", isAuthenticated, requireStripeEnabled, async (req, res, next) => {
    try {
      let client;
      if (req.user!.role === "client") {
        client = await storage.getClientForUser(req.user!.id);
      } else {
        client = await storage.getClient(parseInt(String(req.body.clientId)));
      }
      if (!client) return res.status(404).json({ message: "Client not found" });
      const planRow = await storage.getClientPlan(client.id);
      if (!planRow?.stripeSubscriptionId) return res.status(400).json({ message: "No active subscription" });
      const sub = await resumeSubscription(planRow.stripeSubscriptionId);
      res.json({ status: sub.status, cancelAtPeriodEnd: sub.cancel_at_period_end });
    } catch (err) { next(err); }
  });

  // ── Attachments (messages + ticket-comments) ────────────────────────────

  app.post("/api/attachments", isAuthenticated, upload.single("file"), async (req, res, next) => {
    try {
      if (!req.file) return res.status(400).json({ message: "No file uploaded" });
      const { messageId, ticketId, ticketCommentId } = req.body;
      if (!messageId && !ticketId && !ticketCommentId) {
        return res.status(400).json({ message: "Must attach to message, ticket, or comment" });
      }
      const relativePath = `/uploads/${req.file.filename}`;
      const a = await storage.createAttachment({
        messageId: messageId ? parseInt(messageId) : null,
        ticketId: ticketId ? parseInt(ticketId) : null,
        ticketCommentId: ticketCommentId ? parseInt(ticketCommentId) : null,
        name: req.file.originalname,
        path: relativePath,
        mimeType: req.file.mimetype,
        size: req.file.size,
        uploadedBy: req.user!.id,
      });
      res.status(201).json(a);
    } catch (err) { next(err); }
  });

  app.get("/api/attachments", isAuthenticated, async (req, res, next) => {
    try {
      const { ticketId, messageId } = req.query;
      if (ticketId) return res.json(await storage.getAttachmentsByTicket(parseInt(String(ticketId))));
      if (messageId) return res.json(await storage.getAttachmentsByMessage(parseInt(String(messageId))));
      res.json([]);
    } catch (err) { next(err); }
  });

  // ── Public case studies ─────────────────────────────────────────────────

  app.get("/api/case-studies", async (req, res, next) => {
    try {
      const items = await storage.getPublicMilestones(50);
      // Strip any PII beyond what's intended for public view. We expose:
      // project name, client name, title, summary (or notes if no summary),
      // images, and created date — nothing else.
      res.json(items.map(m => ({
        id: m.id,
        title: m.title,
        summary: m.publicSummary || m.notes || null,
        imagePaths: m.imagePaths,
        clientName: m.clientName,
        projectName: m.projectName,
        createdAt: m.createdAt,
      })));
    } catch (err) { next(err); }
  });

  // Admin-only: flip case-study visibility on a milestone.
  app.patch("/api/milestones/:id/visibility", isAuthenticated, hasAdminAccess, async (req, res, next) => {
    try {
      const { isPublic, publicSummary } = req.body;
      const updated = await storage.updateMilestone(parseInt(req.params.id), {
        isPublic: isPublic === true,
        publicSummary: publicSummary ?? null,
      });
      if (!updated) return res.status(404).json({ message: "Milestone not found" });
      invalidateInitialDataCache();
      res.json(updated);
    } catch (err) { next(err); }
  });

  const httpServer = createServer(app);
  return httpServer;
}
