import "dotenv/config";
import express, { type Request, type Response, type NextFunction } from "express";
import path from "path";
import cors from "cors";
import { createClient } from "@supabase/supabase-js";

const DEFAULT_ALLOWED_ORIGINS = [
  "https://refrimaq-connect.onrender.com",
  "https://refrimaqconnect.com.br",
  "https://www.refrimaqconnect.com.br",
  "https://refrimaq-connect-final.vercel.app",
  "https://refrimaq.com.br",
  "https://www.refrimaq.com.br",
  "http://localhost:3000",
  "http://localhost:5173",
  "http://127.0.0.1:3000",
  "http://127.0.0.1:5173",
];

function getAllowedOrigins(): Set<string> {
  const fromEnv = [
    ...(process.env.ALLOWED_ORIGINS || "").split(","),
    process.env.RENDER_EXTERNAL_URL || "",
  ]
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return new Set([...DEFAULT_ALLOWED_ORIGINS, ...fromEnv]);
}

// Simple in-memory rate limiter for sensitive admin endpoints (/api/users/*)
const USER_API_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const USER_API_RATE_LIMIT_MAX = 20;
const userApiHits = new Map<string, { count: number; resetAt: number }>();

function userApiRateLimiter(req: Request, res: Response, next: NextFunction) {
  const ip = (req.headers["x-forwarded-for"]?.toString().split(",")[0] || req.socket.remoteAddress || "unknown").trim();
  const now = Date.now();
  const entry = userApiHits.get(ip);

  if (!entry || now > entry.resetAt) {
    userApiHits.set(ip, { count: 1, resetAt: now + USER_API_RATE_LIMIT_WINDOW_MS });
    return next();
  }

  if (entry.count >= USER_API_RATE_LIMIT_MAX) {
    return res.status(429).json({ error: "Muitas requisições em /api/users. Tente novamente em alguns minutos." });
  }

  entry.count += 1;
  return next();
}

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;
  const allowedOrigins = getAllowedOrigins();

  app.disable("x-powered-by");

  // Security headers (helmet-equivalent baseline)
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(self), geolocation=(self), microphone=()");
    if (process.env.NODE_ENV === "production") {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    next();
  });

  // Apply strict CORS only to /api endpoints (never block static assets or same-origin requests)
  app.use(
    "/api",
    cors({
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.has(origin.replace(/\/+$/, ""))) {
          return callback(null, true);
        }
        return callback(null, false);
      },
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization"],
    })
  );
  app.use(express.json({ limit: "1mb" }));
  app.use("/api/users", userApiRateLimiter);

  // API routes
  app.post("/api/users/create", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader) return res.status(401).json({ error: "Not authenticated" });

      const supabaseUrl = process.env.VITE_SUPABASE_URL || "";
      const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
      const anonKey = process.env.VITE_SUPABASE_ANON_KEY || "";

      // Verify caller is active admin
      const callerClient = createClient(supabaseUrl, anonKey, {
        global: { headers: { Authorization: authHeader } },
      });
      const { data: { user: caller } } = await callerClient.auth.getUser();
      if (!caller) return res.status(401).json({ error: "Invalid token" });

      const adminClient = createClient(supabaseUrl, serviceRoleKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });

      const { data: callerProfile } = await adminClient
        .from("user_profiles")
        .select("role, active")
        .eq("id", caller.id)
        .maybeSingle();

      if (callerProfile?.role !== "admin" || callerProfile?.active !== true) {
        return res.status(403).json({ error: "Active admin access required" });
      }

      const { email, password, full_name, phone, role, assigned_day_index } = req.body;
      if (!email || !password || !full_name) {
        return res.status(400).json({ error: "email, password, and full_name are required" });
      }

      const { data: newUser, error: createError } = await adminClient.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { full_name, role: role || "technician" },
      });

      if (createError) return res.status(400).json({ error: createError.message });

      await adminClient.from("user_profiles").upsert({
        id: newUser.user.id,
        full_name,
        phone: phone || "",
        role: role || "technician",
        email: email,
        active: true,
        assigned_day_index
      });

      res.status(200).json({ user: { id: newUser.user.id, email: newUser.user.email } });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  app.post("/api/users/update", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader) return res.status(401).json({ error: "Not authenticated" });

      const supabaseUrl = process.env.VITE_SUPABASE_URL || "";
      const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
      const anonKey = process.env.VITE_SUPABASE_ANON_KEY || "";

      const callerClient = createClient(supabaseUrl, anonKey, {
        global: { headers: { Authorization: authHeader } },
      });
      const { data: { user: caller } } = await callerClient.auth.getUser();
      if (!caller) return res.status(401).json({ error: "Invalid token" });

      const adminClient = createClient(supabaseUrl, serviceRoleKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });

      const { data: callerProfile } = await adminClient
        .from("user_profiles")
        .select("role, active")
        .eq("id", caller.id)
        .maybeSingle();

      if (callerProfile?.role !== "admin" || callerProfile?.active !== true) {
        return res.status(403).json({ error: "Active admin access required" });
      }

      const { user_id, email, password, action } = req.body;
      if (!user_id) return res.status(400).json({ error: "user_id is required" });

      if (action === "delete") {
        const { error: deleteError } = await adminClient.auth.admin.deleteUser(user_id);
        if (deleteError) return res.status(400).json({ error: deleteError.message });
        return res.status(200).json({ success: true });
      }

      const updateData: any = {};
      if (email) { updateData.email = email; updateData.email_confirm = true; }
      if (password) updateData.password = password;

      if (Object.keys(updateData).length > 0) {
        const { error: updateError } = await adminClient.auth.admin.updateUserById(user_id, updateData);
        if (updateError) return res.status(400).json({ error: updateError.message });
        
        if (email) {
          await adminClient.from("user_profiles").update({ email }).eq("id", user_id);
        }
      }

      res.status(200).json({ success: true });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });


  // Vite middleware for development (lazy import so production does not require vite)
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    
    // Serve static files with cache control
    app.use(express.static(distPath, {
      setHeaders: (res, filepath) => {
        if (path.basename(filepath) === 'index.html') {
          res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
        } else {
          // Static assets like JS and CSS with unique hashes can be cached
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      }
    }));

    app.get(/.*/, (req, res) => {
      // If a static asset (js, css, png, etc.) is missing, return 404 instead of index.html
      if (req.path.match(/\.(js|css|png|jpg|jpeg|gif|ico|svg|woff|woff2|ttf|eot|json)$/)) {
        return res.status(404).end();
      }
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
