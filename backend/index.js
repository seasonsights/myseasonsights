import { createHash, createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import { config as loadEnv } from "dotenv";
import express from "express";
import { applySecurityHeaders } from "./securityHeaders.js";
import { createGracefulShutdown } from "./serverLifecycle.js";
import {
  createAdminPasswordCredential,
  createAdminPasswordResetWorkflow,
} from "./adminPasswordReset.js";
import { createAdminPasswordResetUrl } from "./adminPasswordResetUrl.js";
import {
  createMediaUploadHandler,
  MAX_MEDIA_UPLOAD_BYTES,
} from "./mediaUpload.js";
import { createChunkedMediaUploadHandlers } from "./chunkedMediaUpload.js";
import {
  createPublicMediaHandler,
  isImmutableMediaFilename,
} from "./mediaDelivery.js";
import {
  createMemoryAnalyticsRepository,
  normalizeAnalyticsFilters,
  validatePageView,
} from "./analytics.js";
import { createSmtpEmailService, isValidEmailAddress } from "./emailService.js";
import { canRetryLeadEmail, createLeadNotificationManager } from "./leadNotifications.js";
import {
  initializeContentStore,
  readContent,
  readPublicContent,
  readReferenceData,
  saveContent,
} from "./contentStore.js";
import {
  checkTiDBHealth,
  clearTiDBAdminLoginFailures,
  clearAllTiDBAdminLoginFailures,
  clearTiDBAdminPasswordReset,
  consumeTiDBRateLimit,
  consumeTiDBAdminPasswordReset,
  closeTiDB,
  createTiDBBackup,
  findRecentTiDBLead,
  finishTiDBLeadNotification,
  getTiDBLead,
  getTiDBAnalyticsDashboard,
  getTiDBBackupRetentionCount,
  getTiDBAdminCredential,
  getTiDBAdminProfile,
  createTiDBAdminSession,
  validateTiDBAdminSession,
  revokeTiDBAdminSession,
  revokeAllTiDBAdminSessions,
  initiateTiDBMediaUpload,
  storeTiDBMediaUploadChunk,
  completeTiDBMediaUpload,
  cancelTiDBMediaUpload,
  cleanupAbandonedTiDBMediaUploads,
  getTiDBMediaChunkById,
  getTiDBMediaMetadataByUrlKey,
  isTiDBAdminLoginLocked,
  isTiDBConfigured,
  claimTiDBLeadNotification,
  listTiDBBackups,
  listTiDBLeads,
  readTiDBBackup,
  streamTiDBBackup,
  recordTiDBAdminLoginFailure,
  restoreTiDBBackup,
  saveTiDBLead,
  saveTiDBAdminCredential,
  saveTiDBAdminProfile,
  saveTiDBAdminPasswordReset,
  saveTiDBAnalyticsPageView,
  saveTiDBMedia,
} from "./tidbStore.js";

const backendDirectory = path.dirname(fileURLToPath(import.meta.url));
loadEnv({ path: path.resolve(backendDirectory, "../.env") });

const app = express();
const port = Number(process.env.PORT) || 4000;
const isProduction = process.env.NODE_ENV === "production";
const backupRetentionCount = getTiDBBackupRetentionCount();

function parseCorsOrigins(value, required) {
  if (!value?.trim()) {
    if (required) throw new Error("CORS_ALLOWED_ORIGINS must contain the production frontend origin(s).");
    return null;
  }

  const origins = value.split(",").map((item) => item.trim()).filter(Boolean);
  if (!origins.length || origins.some((origin) => {
    if (origin === "*") return true;
    try {
      const parsed = new URL(origin);
      return !["http:", "https:"].includes(parsed.protocol) ||
        parsed.origin !== origin ||
        (required && parsed.protocol !== "https:");
    } catch {
      return true;
    }
  })) {
    throw new Error("CORS_ALLOWED_ORIGINS must be a comma-separated list of exact origins without paths or wildcards.");
  }
  for (const previewHost of [process.env.VERCEL_URL, process.env.VERCEL_BRANCH_URL]) {
    if (previewHost) {
      try {
        const previewOrigin = new URL(`https://${previewHost}`).origin;
        origins.push(previewOrigin);
      } catch {
        // Ignore an invalid runtime hostname.
      }
    }
  }
  return new Set(origins);
}

const allowedCorsOrigins = parseCorsOrigins(process.env.CORS_ALLOWED_ORIGINS, isProduction);
const trustProxyHops = process.env.TRUST_PROXY_HOPS;
if (trustProxyHops) {
  const parsedHops = Number(trustProxyHops);
  if (!Number.isInteger(parsedHops) || parsedHops < 1) {
    throw new Error("TRUST_PROXY_HOPS must be a positive integer.");
  }
  app.set("trust proxy", parsedHops);
}
const leads = [];
const sessions = new Map();
const loginAttempts = new Map();
const localRateLimits = new Map();
const localAnalytics = createMemoryAnalyticsRepository();
const mailer = createSmtpEmailService();
const leadNotificationManager = createLeadNotificationManager({
  mailer,
  store: {
    getLead: async (id) => isTiDBConfigured()
      ? getTiDBLead(id)
      : leads.find((lead) => lead.id === id) || null,
    claimNotification: async (id, channel) => {
      if (isTiDBConfigured()) return claimTiDBLeadNotification(id, channel);
      const lead = leads.find((item) => item.id === id);
      const key = channel === "admin" ? "adminEmailStatus" : "customerEmailStatus";
      const attemptsKey = channel === "admin" ? "adminEmailAttempts" : "customerEmailAttempts";
      if (!lead || !["pending", "failed", "not_configured"].includes(lead[key])) return false;
      lead[key] = "sending";
      lead[attemptsKey] = (lead[attemptsKey] || 0) + 1;
      return true;
    },
    finishNotification: async (id, channel, status, failureCode) => {
      if (isTiDBConfigured()) return finishTiDBLeadNotification(id, channel, status, failureCode);
      const lead = leads.find((item) => item.id === id);
      if (!lead) throw new Error("Enquiry notification record was not found.");
      const key = channel === "admin" ? "adminEmailStatus" : "customerEmailStatus";
      const errorKey = channel === "admin" ? "adminEmailError" : "customerEmailError";
      if (lead[key] !== "sending") return;
      lead[key] = status;
      lead[errorKey] = failureCode || "";
    },
  },
});
const sessionLifetime = 8 * 60 * 60 * 1000;
const lockoutDuration = 15 * 60 * 1000;
const maximumLoginAttempts = 5;
const leadRateLimitWindow = 15 * 60 * 1000;
const leadDuplicateWindow = 10 * 60 * 1000;
const maximumLeadSubmissions = 5;
const cookieName = "seasonsights_admin";
if (isProduction && (!process.env.RATE_LIMIT_SECRET || process.env.RATE_LIMIT_SECRET.length < 32)) {
  throw new Error("Production requires RATE_LIMIT_SECRET to contain at least 32 characters.");
}
const rateLimitSecret = process.env.RATE_LIMIT_SECRET || process.env.TIDB_PASSWORD || randomBytes(32).toString("hex");
const adminCredentialPath = process.env.ADMIN_CREDENTIAL_PATH
  ? path.resolve(process.env.ADMIN_CREDENTIAL_PATH)
  : path.join(backendDirectory, "storage", "admin-credentials.json");
const imageDirectory = path.resolve(backendDirectory, "../frontend/public/images");
const uploadDirectory = path.resolve(backendDirectory, "../frontend/public/uploads");
let storedAdminCredential = null;
let localAdminPasswordReset = null;

await initializeContentStore();
await initializeAdminCredentialStore();

app.use((req, res, next) => {
  applySecurityHeaders(req, res, isProduction);
  next();
});
app.use(cors({
  origin(origin, callback) {
    if (!origin || !allowedCorsOrigins && !isProduction) return callback(null, true);
    if (allowedCorsOrigins?.has(origin)) return callback(null, true);
    const error = new Error("Cross-origin request blocked.");
    error.status = 403;
    return callback(error);
  },
}));
app.use(express.json({ limit: "4mb" }));

app.use((req, res, next) => {
  if (/^\/(?:admin(?:\/|$)|api\/admin(?:\/|$))/i.test(req.path)) {
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
  }
  next();
});
app.use("/api", (req, res, next) => {
  if (req.path.startsWith("/admin/") || req.path === "/admin") {
    res.setHeader("Cache-Control", "no-store");
  } else if (req.method === "GET") {
    res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
  } else {
    res.setHeader("Cache-Control", "no-store");
  }
  next();
});
app.use(
  "/images",
  express.static(imageDirectory, {
    index: false,
    setHeaders(response) {
      response.setHeader("X-Content-Type-Options", "nosniff");
    },
  }),
);

function getCookie(request, name) {
  const cookieHeader = request.headers.cookie || "";
  const item = cookieHeader.split(";").map((cookie) => cookie.trim()).find((cookie) => cookie.startsWith(`${name}=`));
  return item ? decodeURIComponent(item.slice(name.length + 1)) : "";
}

function matchesSecret(expected, actual) {
  if (typeof expected !== "string" || typeof actual !== "string") return false;
  const expectedBuffer = Buffer.from(expected);
  const actualBuffer = Buffer.from(actual);
  return expectedBuffer.length === actualBuffer.length && timingSafeEqual(expectedBuffer, actualBuffer);
}

function getDefaultAdminProfile() {
  return {
    name: process.env.ADMIN_NAME?.trim() || process.env.ADMIN_LOGIN_ID || "",
    email: process.env.ADMIN_EMAIL?.trim() || "",
  };
}

function normalizeAdminCredential(credential) {
  const defaults = getDefaultAdminProfile();
  return {
    ...credential,
    loginId: typeof credential.loginId === "string" && credential.loginId.trim()
      ? credential.loginId.trim()
      : process.env.ADMIN_LOGIN_ID?.trim() || "",
    adminName: typeof credential.adminName === "string" && credential.adminName.trim()
      ? credential.adminName.trim()
      : defaults.name,
    adminEmail: typeof credential.adminEmail === "string" && credential.adminEmail.trim()
      ? credential.adminEmail.trim()
      : defaults.email,
  };
}

async function initializeAdminCredentialStore() {
  if (isTiDBConfigured()) {
    let stored = await getTiDBAdminCredential();
    if (
      !stored &&
      process.env.ADMIN_LOGIN_ID?.trim() &&
      typeof process.env.ADMIN_PASSWORD === "string" &&
      process.env.ADMIN_PASSWORD.length >= 12
    ) {
      await saveTiDBAdminCredential(normalizeAdminCredential({
        ...createAdminPasswordCredential(process.env.ADMIN_PASSWORD),
        loginId: process.env.ADMIN_LOGIN_ID,
      }));
      stored = await getTiDBAdminCredential();
    }
    if (stored) {
      if (
        stored.algorithm !== "scrypt" ||
        !/^[\da-f]{32}$/i.test(stored.salt) ||
        !/^[\da-f]{128}$/i.test(stored.hash)
      ) {
        throw new Error("Stored Admin credential data is invalid.");
      }
      storedAdminCredential = normalizeAdminCredential(stored);
    }
    return;
  }

  try {
    const stored = JSON.parse(await readFile(adminCredentialPath, "utf8"));
    if (
      stored?.algorithm !== "scrypt" ||
      !/^[\da-f]{32}$/i.test(stored.salt) ||
      !/^[\da-f]{128}$/i.test(stored.hash)
    ) {
      throw new Error("Stored admin credential data is invalid.");
    }
    storedAdminCredential = normalizeAdminCredential(stored);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function getRateLimitKey(request) {
  return createHmac("sha256", rateLimitSecret).update(request.ip || "unknown").digest("hex");
}

function isLocalAdminLoginLocked(key, now = Date.now()) {
  const attempt = loginAttempts.get(key);
  if (!attempt) return false;
  if (attempt.lockedUntil > now) return true;
  if (now - attempt.windowStartedAt >= lockoutDuration) loginAttempts.delete(key);
  return false;
}

function recordLocalAdminLoginFailure(key, now = Date.now()) {
  const previous = loginAttempts.get(key);
  if (!previous && loginAttempts.size >= 10000) {
    for (const [storedKey, storedAttempt] of loginAttempts) {
      if (storedAttempt.windowStartedAt + lockoutDuration <= now) loginAttempts.delete(storedKey);
    }
    if (loginAttempts.size >= 10000) return false;
  }
  const attempt = !previous || now - previous.windowStartedAt >= lockoutDuration
    ? { failures: 0, windowStartedAt: now, lockedUntil: 0 }
    : previous;
  attempt.failures += 1;
  attempt.lockedUntil = attempt.failures >= maximumLoginAttempts ? now + lockoutDuration : 0;
  loginAttempts.set(key, attempt);
  return true;
}

function consumeLocalRateLimit(scope, key, maximum, windowMs, now = Date.now()) {
  const bucketKey = `${scope}:${key}`;
  let bucket = localRateLimits.get(bucketKey);
  if (!bucket && localRateLimits.size >= 10000) {
    for (const [storedKey, storedBucket] of localRateLimits) {
      if (storedBucket.windowStartedAt + windowMs <= now) localRateLimits.delete(storedKey);
    }
    if (localRateLimits.size >= 10000) return false;
  }
  if (!bucket || bucket.windowStartedAt + windowMs <= now) {
    bucket = { windowStartedAt: now, count: 0 };
  }
  if (bucket.count >= maximum) return false;
  bucket.count += 1;
  localRateLimits.set(bucketKey, bucket);

  return true;
}

function isRecentDuplicateLead(existing, submitted, now = Date.now()) {
  return existing.phone === submitted.phone &&
    existing.name.toLowerCase() === submitted.name.toLowerCase() &&
    existing.destination.toLowerCase() === submitted.destination.toLowerCase() &&
    existing.travelDate === submitted.travelDate &&
    now - Date.parse(existing.createdAt) <= leadDuplicateWindow;
}

function verifyAdminPassword(password, credential = storedAdminCredential) {
  if (typeof password !== "string" || password.length > 128) return false;
  if (!credential) {
    return !isTiDBConfigured() && matchesSecret(process.env.ADMIN_PASSWORD, password);
  }

  const salt = Buffer.from(credential.salt, "hex");
  const expectedHash = Buffer.from(credential.hash, "hex");
  const submittedHash = scryptSync(password, salt, expectedHash.length);
  return expectedHash.length === submittedHash.length && timingSafeEqual(expectedHash, submittedHash);
}

async function saveAdminCredential(nextCredential) {
  const credential = normalizeAdminCredential(nextCredential);
  if (isTiDBConfigured()) {
    await saveTiDBAdminCredential(credential);
    storedAdminCredential = credential;
    return;
  }

  const temporaryPath = `${adminCredentialPath}.${randomUUID()}.tmp`;
  await mkdir(path.dirname(adminCredentialPath), { recursive: true });
  await writeFile(temporaryPath, `${JSON.stringify(credential)}\n`, { encoding: "utf8", flag: "wx" });
  await rename(temporaryPath, adminCredentialPath);
  storedAdminCredential = credential;
}

async function saveAdminPassword(password, currentCredential = storedAdminCredential) {
  await saveAdminCredential(normalizeAdminCredential({
    ...createAdminPasswordCredential(password),
    loginId: currentCredential?.loginId,
    adminName: currentCredential?.adminName,
    adminEmail: currentCredential?.adminEmail,
  }));
}

function getAdminCredentialForReset(profile = null) {
  let credential = storedAdminCredential;
  if (!credential) {
    const configuredPassword = process.env.ADMIN_PASSWORD;
    if (typeof configuredPassword !== "string" || configuredPassword.length < 12) return null;
    credential = createAdminPasswordCredential(configuredPassword);
  }
  return normalizeAdminCredential({
    ...credential,
    loginId: profile?.loginId || credential.loginId,
    adminName: profile?.name || credential.adminName,
    adminEmail: profile?.email || credential.adminEmail,
  });
}

async function loadAdminProfile() {
  const savedProfile = isTiDBConfigured() ? await getTiDBAdminProfile() : null;
  const defaults = getDefaultAdminProfile();
  return {
    loginId: savedProfile?.loginId || storedAdminCredential?.loginId ||
      (isTiDBConfigured() ? "" : process.env.ADMIN_LOGIN_ID || ""),
    name: savedProfile?.name || storedAdminCredential?.adminName || defaults.name,
    email: savedProfile?.email || storedAdminCredential?.adminEmail || defaults.email,
  };
}

async function persistAdminProfile(profile) {
  const credential = getAdminCredentialForReset(await loadAdminProfile());
  if (!credential) throw new Error("Admin credential is unavailable for profile storage.");
  const nextCredential = normalizeAdminCredential({
    ...credential,
    loginId: profile.loginId,
    adminName: profile.name,
    adminEmail: profile.email,
  });
  if (isTiDBConfigured()) await saveTiDBAdminProfile(profile, nextCredential);
  else await saveAdminCredential(nextCredential);
  storedAdminCredential = nextCredential;
}

const adminPasswordResetWorkflow = createAdminPasswordResetWorkflow({
  mailer,
  store: {
    async saveResetToken({ credential, tokenHash, expiresAt }) {
      if (isTiDBConfigured()) {
        await saveTiDBAdminPasswordReset(credential, tokenHash, new Date(expiresAt));
        return;
      }
      localAdminPasswordReset = { tokenHash, expiresAt };
    },
    async clearResetToken() {
      if (isTiDBConfigured()) {
        await clearTiDBAdminPasswordReset();
        return;
      }
      localAdminPasswordReset = null;
    },
    async consumeResetToken(tokenHash, credential) {
      if (isTiDBConfigured()) {
        return consumeTiDBAdminPasswordReset(tokenHash, credential);
      }
      if (
        !localAdminPasswordReset ||
        localAdminPasswordReset.expiresAt <= Date.now() ||
        !matchesSecret(localAdminPasswordReset.tokenHash, tokenHash)
      ) {
        return false;
      }
      await saveAdminCredential(credential);
      localAdminPasswordReset = null;
      return true;
    },
  },
});

async function requireAdmin(request, response, next) {
  const token = getCookie(request, cookieName);
  if (!token) {
    return response.status(401).json({ error: "Please sign in to access the admin portal." });
  }
  try {
    if (isTiDBConfigured()) {
      const valid = await validateTiDBAdminSession(token);
      if (!valid) {
        return response.status(401).json({ error: "Please sign in to access the admin portal." });
      }
    } else {
      const session = sessions.get(token);
      if (!session || session.expiresAt <= Date.now()) {
        if (token) sessions.delete(token);
        return response.status(401).json({ error: "Please sign in to access the admin portal." });
      }
    }
  } catch (error) {
    return response.status(503).json({ error: "Session validation is temporarily unavailable." });
  }
  next();
}

function setSessionCookie(response, token, maxAge) {
  const secure = process.env.NODE_ENV === "production" || process.env.VERCEL ? "; Secure" : "";
  response.setHeader(
    "Set-Cookie",
    `${cookieName}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`,
  );
}

function asyncRoute(handler) {
  return (request, response, next) => {
    Promise.resolve(handler(request, response, next)).catch(next);
  };
}

const handleMediaUpload = asyncRoute(createMediaUploadHandler({ storeMedia: saveTiDBMedia }));
const chunkedMediaUploadHandlers = createChunkedMediaUploadHandlers({
  initiateUpload: initiateTiDBMediaUpload,
  storeChunk: storeTiDBMediaUploadChunk,
  completeUpload: completeTiDBMediaUpload,
  cancelUpload: cancelTiDBMediaUpload,
  cleanupUploads: cleanupAbandonedTiDBMediaUploads,
});
const handlePublicMedia = asyncRoute(createPublicMediaHandler({
  getMediaMetadata: getTiDBMediaMetadataByUrlKey,
  readMediaChunk: getTiDBMediaChunkById,
  isStorageConfigured: isTiDBConfigured,
}));

app.get("/api/health", asyncRoute(async (_req, res) => {
  if (isTiDBConfigured()) await checkTiDBHealth();
  res.json({
    status: "ok",
    service: "seasonsights-api",
    storage: isTiDBConfigured() ? "tidb" : "local",
  });
}));

app.get("/api/public-content", asyncRoute(async (req, res) => {
  const body = JSON.stringify(await readPublicContent());
  const etag = `"${createHash("sha256").update(body).digest("base64url")}"`;
  res.setHeader("ETag", etag);
  const requestedTags = String(req.headers["if-none-match"] || "").split(",").map((tag) => tag.trim());
  if (requestedTags.includes("*") || requestedTags.includes(etag)) {
    return res.status(304).end();
  }
  res.type("json").send(body);
}));

app.post("/api/analytics/page-view", asyncRoute(async (req, res) => {
  const rateLimitKey = getRateLimitKey(req);
  if (!consumeLocalRateLimit("analytics-pageview", rateLimitKey, 120, 60_000)) {
    return res.status(429).json({ error: "Analytics requests are temporarily limited." });
  }

  let event;
  try {
    event = validatePageView(req.body);
  } catch (error) {
    if (error instanceof TypeError) return res.status(400).json({ error: error.message });
    throw error;
  }

  if (!isTiDBConfigured() && isProduction) {
    return res.status(503).json({ error: "Analytics storage is unavailable." });
  }
  const result = isTiDBConfigured()
    ? await saveTiDBAnalyticsPageView(event)
    : await localAnalytics.recordPageView(event);
  return res.status(202).json(result);
}));

function seoOrigin(req) {
  const configured = String(process.env.PUBLIC_SITE_URL || "").trim().replace(/\/+$/, "");
  if (configured) {
    try {
      const url = new URL(configured);
      if (["http:", "https:"].includes(url.protocol) && url.pathname === "/") return url.origin;
    } catch {
      // Invalid PUBLIC_SITE_URL is ignored and the request origin is used for local development.
    }
  }
  return `${req.protocol}://${req.get("host")}`;
}

function xmlEscape(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

app.get("/robots.txt", (req, res) => {
  const origin = seoOrigin(req);
  res.type("text/plain").send(
    `User-agent: *\nAllow: /\nDisallow: /admin/\nDisallow: /api/admin/\nSitemap: ${origin}/sitemap.xml\n`,
  );
});

app.get("/sitemap.xml", asyncRoute(async (req, res) => {
  const origin = seoOrigin(req);
  const content = await readContent();
  const paths = new Set(["/", "/domestic", "/pilgrimage", "/about", "/contact"]);

  for (const region of content.regions) {
    if (region?.id) paths.add(`/regions/${encodeURIComponent(region.id)}`);
  }
  for (const season of content.seasons) {
    if (season?.id) paths.add(`/seasons/${encodeURIComponent(season.id)}`);
  }
  for (const destination of content.destinations) {
    if (destination?.id) paths.add(`/domestic?trip=${encodeURIComponent(destination.id)}`);
  }
  for (const pilgrimage of content.pilgrimages) {
    if (pilgrimage?.id) paths.add(`/pilgrimage?trip=${encodeURIComponent(pilgrimage.id)}`);
  }
  for (const pkg of content.packages) {
    if (typeof pkg?.href === "string" && /^\/(?!\/|admin(?:\/|$)|api\/)[^\s?#]+$/.test(pkg.href)) {
      paths.add(pkg.href);
    }
  }

  const urls = [...paths].map((pathname) => {
    const [pathOnly, query = ""] = pathname.split("?");
    const href = `${origin}${pathOnly}${query ? `?${query}` : ""}`;
    return `  <url><loc>${xmlEscape(href)}</loc></url>`;
  });

  res.type("application/xml").send(
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    `${urls.join("\n")}\n` +
    `</urlset>\n`,
  );
}));

app.get("/api/packages", asyncRoute(async (_req, res) => res.json((await readContent()).packages)));
app.get("/api/pilgrimages", asyncRoute(async (_req, res) => res.json((await readContent()).pilgrimages)));
app.get("/api/regions", asyncRoute(async (_req, res) => res.json((await readContent()).regions)));
app.get("/api/seasons", asyncRoute(async (_req, res) => res.json((await readContent()).seasons)));
app.get("/api/states", asyncRoute(async (_req, res) => res.json((await readReferenceData()).states)));
app.get("/api/attractions", asyncRoute(async (_req, res) => res.json((await readReferenceData()).attractions)));
app.get("/api/site-content", asyncRoute(async (_req, res) => res.json((await readContent()).siteContent)));

app.get("/api/destinations", asyncRoute(async (req, res) => {
  const content = await readContent();
  const { season, region, state, search } = req.query;
  const results = content.destinations.filter((destination) => {
    const matchesSeason =
      !season ||
      (destination.seasons || [destination.season]).some(
        (value) => String(value).toLowerCase() === String(season).toLowerCase(),
      );
    const matchesRegion =
      !region || String(destination.region || "").toLowerCase() === String(region).toLowerCase();
    const matchesState =
      !state || String(destination.state || "").toLowerCase() === String(state).toLowerCase();
    const matchesSearch =
      !search ||
      `${destination.name || ""} ${destination.region || ""} ${destination.state || ""}`
        .toLowerCase()
        .includes(String(search).toLowerCase());
    return matchesSeason && matchesRegion && matchesState && matchesSearch;
  });
  res.json(results);
}));

app.post("/api/admin/login", asyncRoute(async (req, res) => {
  const credential = isTiDBConfigured() ? await getTiDBAdminCredential() : storedAdminCredential;
  const loginId = credential?.loginId || (isTiDBConfigured() ? "" : process.env.ADMIN_LOGIN_ID || "");
  const passwordConfigured = credential ||
    (!isTiDBConfigured() && typeof process.env.ADMIN_PASSWORD === "string" && process.env.ADMIN_PASSWORD.length >= 12);
  if (!loginId || !passwordConfigured) {
    return res.status(503).json({
      error: "Admin login is not configured. Set initial Admin credentials or restore the Admin credential in TiDB.",
    });
  }

  const clientKey = getRateLimitKey(req);
  const isLocked = isTiDBConfigured()
    ? await isTiDBAdminLoginLocked(clientKey)
    : isLocalAdminLoginLocked(clientKey);
  if (isLocked) {
    return res.status(429).json({ error: "Too many failed sign-in attempts. Try again in 15 minutes." });
  }

  const submittedId = typeof req.body?.loginId === "string" ? req.body.loginId : "";
  const submittedPassword = typeof req.body?.password === "string" ? req.body.password : "";
  if (!matchesSecret(loginId, submittedId) || !verifyAdminPassword(submittedPassword, credential)) {
    if (isTiDBConfigured()) {
      await recordTiDBAdminLoginFailure(clientKey, maximumLoginAttempts, lockoutDuration);
    } else if (!recordLocalAdminLoginFailure(clientKey)) {
      return res.status(429).json({ error: "Too many failed sign-in attempts. Try again in 15 minutes." });
    }
    return res.status(401).json({ error: "The login ID or password is incorrect." });
  }

  if (isTiDBConfigured()) await clearTiDBAdminLoginFailures(clientKey);
  else loginAttempts.delete(clientKey);
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + sessionLifetime);
  if (isTiDBConfigured()) await createTiDBAdminSession(token, expiresAt);
  else sessions.set(token, { expiresAt: expiresAt.getTime() });
  setSessionCookie(res, token, sessionLifetime / 1000);
  return res.json({ authenticated: true });
}));

app.post("/api/admin/password/forgot", asyncRoute(async (req, res) => {
  const clientKey = getRateLimitKey(req);
  const allowed = isTiDBConfigured()
    ? await consumeTiDBRateLimit("admin-password-reset", clientKey, 3, 60 * 60 * 1000)
    : consumeLocalRateLimit("admin-password-reset", clientKey, 3, 60 * 60 * 1000);
  if (!allowed) {
    return res.status(429).json({ error: "Too many reset requests. Please try again later." });
  }

  const profile = await loadAdminProfile();
  const credential = getAdminCredentialForReset(profile);
  if (!profile.loginId || !credential || !isValidEmailAddress(profile.email) || !mailer.isConfigured) {
    return res.status(503).json({ error: "Password reset is not available. Contact the site administrator." });
  }

  try {
    await adminPasswordResetWorkflow.requestReset(
      credential,
      (token) => createAdminPasswordResetUrl({
        configuredOrigin: process.env.PUBLIC_SITE_URL,
        requestOrigin: req.get("origin"),
        requestReferer: req.get("referer"),
        requestProtocol: req.protocol,
        requestHost: req.get("host"),
        token,
        isProduction,
        allowedOrigins: allowedCorsOrigins,
      }),
      profile.email,
    );
  } catch (error) {
    console.error("Admin password reset request failed:", error.stack || error.message);
    return res.status(503).json({ error: "Password reset email could not be sent. Please try again later." });
  }

  return res.status(202).json({
    message: "If password recovery is enabled, instructions were sent to the configured administrator email.",
  });
}));

app.post("/api/admin/password/reset", asyncRoute(async (req, res) => {
  const clientKey = getRateLimitKey(req);
  const allowed = isTiDBConfigured()
    ? await consumeTiDBRateLimit("admin-password-reset-confirm", clientKey, 10, 15 * 60 * 1000)
    : consumeLocalRateLimit("admin-password-reset-confirm", clientKey, 10, 15 * 60 * 1000);
  if (!allowed) {
    return res.status(429).json({ error: "Too many reset attempts. Please try again later." });
  }

  let credential;
  try {
    credential = await adminPasswordResetWorkflow.resetPassword({
      token: req.body?.token,
      newPassword: req.body?.newPassword,
      confirmPassword: req.body?.confirmPassword,
    });
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ error: error.message });
    throw error;
  }

  storedAdminCredential = normalizeAdminCredential({
    ...credential,
    loginId: storedAdminCredential?.loginId,
    adminName: storedAdminCredential?.adminName,
    adminEmail: storedAdminCredential?.adminEmail,
  });
  if (isTiDBConfigured()) {
    await revokeAllTiDBAdminSessions();
    await clearAllTiDBAdminLoginFailures();
  } else {
    sessions.clear();
    loginAttempts.clear();
  }
  return res.json({ updated: true });
}));

app.get("/api/admin/session", requireAdmin, (_req, res) => {
  res.json({ authenticated: true });
});

app.get("/api/admin/profile", requireAdmin, asyncRoute(async (_req, res) => {
  res.json(await loadAdminProfile());
}));

app.put("/api/admin/profile", requireAdmin, asyncRoute(async (req, res) => {
  const profile = {
    loginId: typeof req.body?.loginId === "string" ? req.body.loginId.trim() : "",
    name: typeof req.body?.name === "string" ? req.body.name.trim() : "",
    email: typeof req.body?.email === "string" ? req.body.email.trim() : "",
  };
  if (!profile.loginId || profile.loginId.length > 120 || /[\u0000-\u001f\u007f]/.test(profile.loginId)) {
    return res.status(400).json({ error: "Admin login ID must be between 1 and 120 characters." });
  }
  if (!profile.name || profile.name.length > 120) {
    return res.status(400).json({ error: "Admin name must be between 1 and 120 characters." });
  }
  if (!isValidEmailAddress(profile.email) || profile.email.length > 254) {
    return res.status(400).json({ error: "Enter a valid Admin email address." });
  }
  try {
    await persistAdminProfile(profile);
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ error: "That Admin login ID is already in use." });
    }
    throw error;
  }
  return res.json(profile);
}));

app.put("/api/admin/password", requireAdmin, asyncRoute(async (req, res) => {
  const currentPassword = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
  const newPassword = typeof req.body?.newPassword === "string" ? req.body.newPassword : "";
  if (!newPassword || newPassword.length < 12 || newPassword.length > 128) {
    return res.status(400).json({ error: "New password must be between 12 and 128 characters." });
  }
  const credential = isTiDBConfigured() ? await getTiDBAdminCredential() : storedAdminCredential;
  if (!verifyAdminPassword(currentPassword, credential)) {
    return res.status(401).json({ error: "Current password is incorrect." });
  }
  if (matchesSecret(currentPassword, newPassword)) {
    return res.status(400).json({ error: "Choose a new password different from your current password." });
  }

  try {
    if (isTiDBConfigured()) await clearAllTiDBAdminLoginFailures();
    await saveAdminPassword(newPassword, credential);
    const token = randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + sessionLifetime);
    if (isTiDBConfigured()) {
      await revokeAllTiDBAdminSessions();
      await createTiDBAdminSession(token, expiresAt);
    } else {
      sessions.clear();
      loginAttempts.clear();
      sessions.set(token, { expiresAt: expiresAt.getTime() });
    }
    setSessionCookie(res, token, sessionLifetime / 1000);
    return res.json({ updated: true });
  } catch (error) {
    console.error("Admin password update failed:", error.message);
    return res.status(500).json({ error: "The password could not be saved. Please try again." });
  }
}));

app.post("/api/admin/logout", asyncRoute(async (req, res) => {
  const token = getCookie(req, cookieName);
  if (isTiDBConfigured()) {
    if (token) await revokeTiDBAdminSession(token);
  } else if (token) {
    sessions.delete(token);
  }
  setSessionCookie(res, "", 0);
  res.json({ authenticated: false });
}));

app.get("/api/admin/content", requireAdmin, asyncRoute(async (_req, res) => {
  res.json(await readContent());
}));

app.get("/api/admin/portal-data", requireAdmin, asyncRoute(async (_req, res) => {
  const [content, referenceData, leadsResult] = await Promise.all([
    readContent(),
    readReferenceData(),
    isTiDBConfigured()
      ? listTiDBLeads()
      : Promise.resolve([...leads].sort((left, right) => right.createdAt.localeCompare(left.createdAt))),
  ]);
  res.json({ content, ...referenceData, leads: leadsResult });
}));

app.get("/api/admin/analytics", requireAdmin, asyncRoute(async (req, res) => {
  try {
    normalizeAnalyticsFilters(req.query);
  } catch (error) {
    if (error instanceof TypeError) return res.status(400).json({ error: error.message });
    throw error;
  }
  if (!isTiDBConfigured() && isProduction) {
    return res.status(503).json({ error: "Analytics storage is unavailable." });
  }
  const dashboard = isTiDBConfigured()
    ? await getTiDBAnalyticsDashboard(req.query)
    : await localAnalytics.getDashboard(req.query);
  return res.json(dashboard);
}));

app.get("/api/admin/leads", requireAdmin, asyncRoute(async (_req, res) => {
  const items = isTiDBConfigured()
    ? await listTiDBLeads()
    : [...leads].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  res.json(items);
}));

app.post("/api/admin/leads/:id/retry-email", requireAdmin, asyncRoute(async (req, res) => {
  if (!/^[\da-f-]{36}$/i.test(req.params.id)) {
    return res.status(400).json({ error: "Enquiry ID is invalid." });
  }
  const lead = isTiDBConfigured()
    ? await getTiDBLead(req.params.id)
    : leads.find((item) => item.id === req.params.id) || null;
  if (!lead) return res.status(404).json({ error: "Enquiry was not found." });
  if (!canRetryLeadEmail(lead)) {
    return res.status(409).json({ error: "No failed email notifications are eligible for retry." });
  }
  const updatedLead = await leadNotificationManager.retryFailedNotifications(lead);
  return res.json({
    leadId: updatedLead.id,
    adminEmailStatus: updatedLead.adminEmailStatus,
    customerEmailStatus: updatedLead.customerEmailStatus,
  });
}));

app.get("/api/admin/database-backups", requireAdmin, asyncRoute(async (_req, res) => {
  res.json({
    backups: await listTiDBBackups(),
    retentionCount: backupRetentionCount,
    scheduled: false,
  });
}));

app.post("/api/admin/database-backups", requireAdmin, asyncRoute(async (_req, res) => {
  const backup = await createTiDBBackup();
  res.status(201).json(backup);
}));

app.get("/api/admin/database-backups/:id/download", requireAdmin, asyncRoute(async (req, res) => {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${req.params.id}.json"`);
  res.setHeader("Cache-Control", "no-store");
  const backup = await streamTiDBBackup(req.params.id, async (chunk) => {
    if (!res.write(chunk)) await new Promise((resolve) => res.once("drain", resolve));
  });
  res.end();
}));

app.post("/api/admin/database-backups/:id/restore", requireAdmin, asyncRoute(async (req, res) => {
  const restore = await restoreTiDBBackup(req.params.id, {
    confirmation: req.body?.confirmation,
  });
  res.json({ restored: true, ...restore });
}));

app.put("/api/admin/content", requireAdmin, async (req, res) => {
  try {
    const profile = await loadAdminProfile();
    const content = await saveContent(req.body, profile.name || process.env.ADMIN_LOGIN_ID);
    res.json(content);
  } catch (error) {
    console.error("Admin content update failed:", error.stack || error.message);
    const message = error.code === "INVALID_HERO_VIDEO_URL"
      ? error.message
      : "Content could not be saved.";
    res.status(400).json({ error: message });
  }
});

app.post(
  "/api/admin/uploads",
  requireAdmin,
  express.raw({ type: () => true, limit: MAX_MEDIA_UPLOAD_BYTES }),
  handleMediaUpload,
);

app.post(
  "/api/admin/uploads/init",
  requireAdmin,
  express.json({ limit: "64kb" }),
  asyncRoute(chunkedMediaUploadHandlers.initiate),
);

app.post(
  "/api/admin/uploads/chunk",
  requireAdmin,
  express.json({ limit: "4mb" }),
  asyncRoute(chunkedMediaUploadHandlers.chunk),
);

app.post(
  "/api/admin/uploads/complete",
  requireAdmin,
  express.json({ limit: "64kb" }),
  asyncRoute(chunkedMediaUploadHandlers.complete),
);

app.delete(
  "/api/admin/uploads/:uploadId",
  requireAdmin,
  asyncRoute(chunkedMediaUploadHandlers.cancel),
);

app.route("/uploads/:filename")
  .head(handlePublicMedia)
  .get(handlePublicMedia);

app.use(
  "/uploads",
  express.static(uploadDirectory, {
    index: false,
    setHeaders(response, filePath) {
      response.setHeader("X-Content-Type-Options", "nosniff");
      if (isImmutableMediaFilename(path.basename(filePath))) {
        response.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      }
    },
  }),
);

app.post("/api/leads", asyncRoute(async (req, res) => {
  const { name, phone, destination, travelDate, travelers } = req.body ?? {};
  const deliveryMethod = req.body?.deliveryMethod ?? "whatsapp";
  const cleanName = typeof name === "string" ? name.trim() : "";
  const cleanPhone = typeof phone === "string" ? phone.trim() : "";
  const cleanDestination = typeof destination === "string" ? destination.trim() : "";
  const submittedCustomFields = req.body?.customFields;
  const customFields = submittedCustomFields && typeof submittedCustomFields === "object" && !Array.isArray(submittedCustomFields)
    ? Object.fromEntries(Object.entries(submittedCustomFields).slice(0, 40).flatMap(([key, value]) => {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(key) || typeof value !== "string") return [];
      const cleanValue = value.trim().slice(0, 500);
      return cleanValue ? [[key, cleanValue]] : [];
    }))
    : {};
  const builtInFieldIds = new Set(["name", "phone", "destination", "travelDate", "travelers", "deliveryMethod"]);
  const content = await readContent();
  const configuredFields = content.siteContent.contact.formFields || [];
  const fieldValue = (field) => {
    const value = field.id === "deliveryMethod"
      ? deliveryMethod
      : builtInFieldIds.has(field.id)
        ? req.body?.[field.id]
        : customFields[field.id];
    return typeof value === "string" ? value.trim() : "";
  };

  if (cleanName.length > 100) {
    return res.status(400).json({ error: "Name must be 100 characters or fewer." });
  }
  if (cleanPhone && !/^[+()\d\s-]{7,20}$/.test(cleanPhone)) {
    return res.status(400).json({ error: "Please enter a valid phone number." });
  }
  if (cleanDestination.length > 100) {
    return res.status(400).json({ error: "Destination must be 100 characters or fewer." });
  }
  if (customFields.email && !isValidEmailAddress(customFields.email)) {
    return res.status(400).json({ error: "Please enter a valid email address." });
  }
  if (!["whatsapp", "email"].includes(deliveryMethod)) {
    return res.status(400).json({ error: "Choose WhatsApp or email as your preferred contact method." });
  }
  for (const field of configuredFields.filter((item) => item.visible !== false)) {
    const value = fieldValue(field);
    if (field.required && !value) {
      return res.status(400).json({ error: `${field.label} is required.` });
    }
    if (field.type === "select" && value) {
      const allowedValues = field.options.map((option) => (
        field.id === "deliveryMethod" ? option.toLowerCase() : option
      ));
      if (!allowedValues.includes(value)) {
        return res.status(400).json({ error: `Choose a valid option for ${field.label}.` });
      }
    }
  }

  const lead = {
    id: randomUUID(),
    name: cleanName,
    phone: cleanPhone,
    destination: cleanDestination,
    travelDate: typeof travelDate === "string" ? travelDate.slice(0, 30) : "",
    travelers: typeof travelers === "string" ? travelers.slice(0, 100) : "2 Adults",
    deliveryMethod,
    customFields,
    adminEmailStatus: "pending",
    customerEmailStatus: isValidEmailAddress(customFields.email) ? "pending" : "not_applicable",
    adminEmailError: "",
    customerEmailError: "",
    createdAt: new Date().toISOString(),
  };
  const rateLimitKey = getRateLimitKey(req);
  const withinLeadLimit = isTiDBConfigured()
    ? await consumeTiDBRateLimit("lead-submit", rateLimitKey, maximumLeadSubmissions, leadRateLimitWindow)
    : consumeLocalRateLimit("lead-submit", rateLimitKey, maximumLeadSubmissions, leadRateLimitWindow);
  if (!withinLeadLimit) {
    return res.status(429).json({ error: "Too many trip enquiries. Please try again later." });
  }

  const duplicate = !lead.name || !lead.phone || !lead.destination
    ? null
    : isTiDBConfigured()
      ? await findRecentTiDBLead(lead, leadDuplicateWindow)
      : leads.find((item) => isRecentDuplicateLead(item, lead));
  if (duplicate) {
    return res.status(201).json({
      message: "Thanks! A travel expert will be in touch shortly.",
      leadId: duplicate.id,
    });
  }

  try {
    if (isTiDBConfigured()) await saveTiDBLead(lead);
    else leads.push(lead);
  } catch (error) {
    console.error("Could not save trip enquiry:", error.message);
    return res.status(500).json({ error: "Your enquiry could not be saved. Please try again." });
  }

  try {
    const updatedLead = await leadNotificationManager.notifyNewLead(lead);
    if (updatedLead) Object.assign(lead, updatedLead);
  } catch (error) {
    console.error("Enquiry email notification state could not be updated:", error.stack || error.message);
  }

  return res.status(201).json({
    message: "Thanks! A travel expert will be in touch shortly.",
    leadId: lead.id,
  });
}));

app.use((err, _req, res, _next) => {
  console.error("API request failed:", err.stack || err.message);
  const status = Number(err.status) >= 400 && Number(err.status) < 600 ? Number(err.status) : 500;
  const errorMessages = {
    400: "Invalid request.",
    403: "Request origin is not allowed.",
    404: "Not found.",
    413: "Request is too large.",
    415: "Unsupported request type.",
    409: "Backup restore could not be completed. Check that it matches the current database schema.",
    503: "Database backup service is unavailable.",
  };
  res.status(status).json({
    error: status === 503
      ? errorMessages[503]
      : status >= 500
        ? "Something went wrong. Please try again."
        : errorMessages[status] || "Request could not be completed.",
  });
});

export { app };

if (!process.env.VERCEL) {
  const server = app.listen(port, () => {
    console.log(`SeasonSights API listening on port ${port}`);
  });

  const shutdown = createGracefulShutdown(server, closeTiDB);
  process.once("SIGINT", () => { void shutdown("SIGINT"); });
  process.once("SIGTERM", () => { void shutdown("SIGTERM"); });
}
