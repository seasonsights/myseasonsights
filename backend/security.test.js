import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { MAX_MEDIA_UPLOAD_BYTES } from "./mediaUpload.js";
import { applySecurityHeaders } from "./securityHeaders.js";
import { createGracefulShutdown } from "./serverLifecycle.js";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const allowedOrigin = "https://allowed.example";
const adminLoginId = "security-test-admin";
const adminPassword = "security-test-password-123";
let baseUrl;
let credentialDirectory;
let serverProcess;
let startupOutput = "";
let errorOutput = "";

async function findOpenPort() {
  const listener = net.createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function request(pathname, { ip, ...options } = {}) {
  const headers = new Headers(options.headers || {});
  if (ip) headers.set("X-Forwarded-For", ip);
  return fetch(`${baseUrl}${pathname}`, { ...options, headers });
}

async function login(ip) {
  return request("/api/admin/login", {
    ip,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ loginId: adminLoginId, password: adminPassword }),
  });
}

async function submitLead(ip, overrides = {}) {
  return request("/api/leads", {
    ip,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Security Regression",
      phone: "9876543210",
      destination: "Test destination",
      travelDate: "2027-01-10",
      travelers: "2 Adults",
      deliveryMethod: "whatsapp",
      ...overrides,
    }),
  });
}

before(async () => {
  const port = await findOpenPort();
  baseUrl = `http://127.0.0.1:${port}`;
  credentialDirectory = await mkdtemp(path.join(os.tmpdir(), "seasonsights-security-"));
  serverProcess = spawn(process.execPath, ["backend/index.js"], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(port),
      ADMIN_LOGIN_ID: adminLoginId,
      ADMIN_PASSWORD: adminPassword,
      ADMIN_NAME: "Security Test Admin",
      ADMIN_EMAIL: "security-test-admin@example.com",
      ADMIN_CREDENTIAL_PATH: path.join(credentialDirectory, "credentials.json"),
      BACKEND_INSTANCE_COUNT: "1",
      CORS_ALLOWED_ORIGINS: allowedOrigin,
      TRUST_PROXY_HOPS: "1",
      RATE_LIMIT_SECRET: "security-test-rate-limit-secret-for-tests",
      TIDB_HOST: "",
      TIDB_PORT: "",
      TIDB_USER: "",
      TIDB_PASSWORD: "",
      TIDB_DATABASE: "",
      SMTP_HOST: "",
      SMTP_USER: "",
      SMTP_PASSWORD: "",
      ADMIN_NOTIFICATION_EMAIL: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  serverProcess.stdout.setEncoding("utf8");
  serverProcess.stderr.setEncoding("utf8");
  serverProcess.stdout.on("data", (chunk) => { startupOutput += chunk; });
  serverProcess.stderr.on("data", (chunk) => { errorOutput += chunk; });

  const startupDeadline = Date.now() + 15000;
  while (!startupOutput.includes(`SeasonSights API listening on port ${port}`)) {
    if (serverProcess.exitCode !== null) {
      throw new Error(`Security test backend exited before startup: ${errorOutput}`);
    }
    if (Date.now() >= startupDeadline) {
      serverProcess.kill();
      throw new Error(`Security test backend did not start: ${errorOutput}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
});

after(async () => {
  if (serverProcess && serverProcess.exitCode === null && serverProcess.signalCode === null) {
    serverProcess.kill();
    await once(serverProcess, "exit");
  }
  if (credentialDirectory) await rm(credentialDirectory, { recursive: true, force: true });
});

test("sets secure response headers without breaking API responses", async () => {
  const response = await request("/api/health");
  assert.equal(response.status, 200);
  const contentSecurityPolicy = response.headers.get("content-security-policy");
  assert.match(contentSecurityPolicy, /frame-ancestors 'none'/);
  const frameSources = contentSecurityPolicy.split(";").map((directive) => directive.trim())
    .find((directive) => directive.startsWith("frame-src "));
  for (const host of [
    "https://www.youtube-nocookie.com",
    "https://player.vimeo.com",
    "https://assets.pinterest.com",
    "https://www.dailymotion.com",
    "https://www.facebook.com",
    "https://www.instagram.com",
    "https://www.tiktok.com",
  ]) {
    assert.ok(frameSources.includes(host), `CSP does not allow the ${host} video player.`);
  }
  assert.doesNotMatch(frameSources, /\s\*$/);
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("referrer-policy"), "strict-origin-when-cross-origin");

  const secureHeaders = new Map();
  applySecurityHeaders(
    { secure: true },
    { setHeader: (name, value) => secureHeaders.set(name.toLowerCase(), value) },
    true,
  );
  assert.equal(secureHeaders.get("strict-transport-security"), "max-age=31536000; includeSubDomains");
  const insecureHeaders = new Map();
  applySecurityHeaders(
    { secure: false },
    { setHeader: (name, value) => insecureHeaders.set(name.toLowerCase(), value) },
    true,
  );
  assert.equal(insecureHeaders.has("strict-transport-security"), false);
});

test("publishes sitemap and robots rules while keeping private routes out of search", async () => {
  const sitemap = await request("/sitemap.xml");
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.headers.get("content-type"), /application\/xml/);
  const sitemapBody = await sitemap.text();
  assert.match(sitemapBody, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
  assert.match(sitemapBody, /<loc>http:\/\/127\.0\.0\.1:/);
  assert.doesNotMatch(sitemapBody, /\/admin\//);

  const robots = await request("/robots.txt");
  assert.equal(robots.status, 200);
  assert.match(robots.headers.get("content-type"), /text\/plain/);
  const robotsBody = await robots.text();
  assert.match(robotsBody, /Disallow: \/admin\//);
  assert.match(robotsBody, /Disallow: \/api\/admin\//);
  assert.match(robotsBody, /Sitemap:/);

  const admin = await request("/api/admin/session");
  assert.match(admin.headers.get("x-robots-tag"), /noindex, nofollow/);
});

test("serves consolidated public content with revalidation caching", async () => {
  const first = await request("/api/public-content");
  assert.equal(first.status, 200);
  assert.match(first.headers.get("cache-control"), /public, max-age=0, must-revalidate/);
  const etag = first.headers.get("etag");
  assert.ok(etag);
  const body = await first.json();
  for (const key of ["packages", "destinations", "pilgrimages", "regions", "seasons", "states", "attractions", "siteContent"]) {
    assert.ok(Object.hasOwn(body, key), `public content response is missing ${key}`);
  }

  const revalidated = await request("/api/public-content", { headers: { "If-None-Match": etag } });
  assert.equal(revalidated.status, 304, `ETag did not revalidate: ${etag} -> ${revalidated.headers.get("etag")}`);
  assert.match(revalidated.headers.get("cache-control"), /must-revalidate/);
  assert.doesNotMatch(JSON.stringify(body), /application_content/);
});

test("production configuration rejects missing CORS origins", async () => {
  const invoke = (env) => new Promise((resolve) => {
    const child = spawn(process.execPath, ["backend/index.js"], {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        NODE_ENV: "production",
        BACKEND_INSTANCE_COUNT: "2",
        CORS_ALLOWED_ORIGINS: "",
        TIDB_HOST: "",
        TIDB_PORT: "",
        TIDB_USER: "",
        TIDB_PASSWORD: "",
        TIDB_DATABASE: "",
        RATE_LIMIT_SECRET: "security-test-rate-limit-secret-for-tests",
        ...env,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("exit", (code) => resolve({ code, stderr }));
  });

  const missingOrigins = await invoke({});
  assert.notEqual(missingOrigins.code, 0);
  assert.match(missingOrigins.stderr, /CORS_ALLOWED_ORIGINS/);

  const wildcardOrigin = await invoke({ BACKEND_INSTANCE_COUNT: "1", CORS_ALLOWED_ORIGINS: "*" });
  assert.notEqual(wildcardOrigin.code, 0);
  assert.match(wildcardOrigin.stderr, /exact origins/);

  const missingRateLimitSecret = await invoke({
    BACKEND_INSTANCE_COUNT: "1",
    CORS_ALLOWED_ORIGINS: allowedOrigin,
    RATE_LIMIT_SECRET: "",
  });
  assert.notEqual(missingRateLimitSecret.code, 0);
  assert.match(missingRateLimitSecret.stderr, /RATE_LIMIT_SECRET/);

  const shortRateLimitSecret = await invoke({
    BACKEND_INSTANCE_COUNT: "1",
    CORS_ALLOWED_ORIGINS: allowedOrigin,
    RATE_LIMIT_SECRET: "too-short",
  });
  assert.notEqual(shortRateLimitSecret.code, 0);
  assert.match(shortRateLimitSecret.stderr, /at least 32 characters/);

  const exactOrigin = await invoke({
    BACKEND_INSTANCE_COUNT: "1",
    CORS_ALLOWED_ORIGINS: allowedOrigin,
  });
  assert.notEqual(exactOrigin.code, 0);
  assert.doesNotMatch(exactOrigin.stderr, /CORS_ALLOWED_ORIGINS/);
  assert.match(exactOrigin.stderr, /TiDB must be configured in production/);
});

test("denies unauthenticated Admin API access", async () => {
  const protectedRoutes = [
    ["GET", "/api/admin/session"],
    ["GET", "/api/admin/profile"],
    ["GET", "/api/admin/content"],
    ["GET", "/api/admin/portal-data"],
    ["GET", "/api/admin/analytics"],
    ["GET", "/api/admin/leads"],
    ["GET", "/api/admin/database-backups"],
    ["PUT", "/api/admin/content"],
    ["PUT", "/api/admin/password"],
    ["PUT", "/api/admin/profile"],
    ["POST", "/api/admin/uploads"],
    ["POST", "/api/admin/uploads/init"],
    ["POST", "/api/admin/uploads/chunk"],
    ["POST", "/api/admin/uploads/complete"],
    ["DELETE", "/api/admin/uploads/123e4567-e89b-42d3-a456-426614174000"],
    ["POST", "/api/admin/leads/123e4567-e89b-42d3-a456-426614174000/retry-email"],
    ["POST", "/api/admin/database-backups"],
    ["GET", "/api/admin/database-backups/20260101T010101-000Z-12345678-1234-1234-1234-123456789abc/download"],
    ["POST", "/api/admin/database-backups/20260101T010101-000Z-12345678-1234-1234-1234-123456789abc/restore"],
  ];
  for (const [method, pathname] of protectedRoutes) {
    const response = await request(pathname, {
      method,
      headers: { "Content-Type": method === "POST" ? "application/octet-stream" : "application/json" },
      body: method === "GET" ? undefined : method === "POST" ? Buffer.from("invalid") : "{}",
    });
    assert.equal(response.status, 401, `${method} ${pathname}`);
    assert.equal(typeof (await response.json()).error, "string");
  }
});

test("saves Admin login ID, name, and recovery email to the private profile store", async () => {
  const authenticated = await login("198.51.100.232");
  assert.equal(authenticated.status, 200);
  const cookie = authenticated.headers.get("set-cookie").split(";")[0];
  const headers = { Cookie: cookie, "Content-Type": "application/json" };

  const initialProfile = await request("/api/admin/profile", { headers });
  assert.equal(initialProfile.status, 200);
  assert.deepEqual(await initialProfile.json(), {
    loginId: adminLoginId,
    name: "Security Test Admin",
    email: "security-test-admin@example.com",
  });

  const savedProfile = await request("/api/admin/profile", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      loginId: "updated-security-admin",
      name: "Updated Test Admin",
      email: "reset-recipient@example.com",
    }),
  });
  assert.equal(savedProfile.status, 200);
  assert.deepEqual(await savedProfile.json(), {
    loginId: "updated-security-admin",
    name: "Updated Test Admin",
    email: "reset-recipient@example.com",
  });

  const missingLoginId = await request("/api/admin/profile", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      loginId: " ",
      name: "Updated Test Admin",
      email: "reset-recipient@example.com",
    }),
  });
  assert.equal(missingLoginId.status, 400);

  const reloadedProfile = await request("/api/admin/profile", { headers });
  assert.deepEqual(await reloadedProfile.json(), {
    loginId: "updated-security-admin",
    name: "Updated Test Admin",
    email: "reset-recipient@example.com",
  });

  const changedLogin = await request("/api/admin/login", {
    ip: "198.51.100.231",
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ loginId: "updated-security-admin", password: adminPassword }),
  });
  assert.equal(changedLogin.status, 200);
  const oldLogin = await request("/api/admin/login", {
    ip: "198.51.100.230",
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ loginId: adminLoginId, password: adminPassword }),
  });
  assert.equal(oldLogin.status, 401);
  const restoredProfile = await request("/api/admin/profile", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      loginId: adminLoginId,
      name: "Updated Test Admin",
      email: "reset-recipient@example.com",
    }),
  });
  assert.equal(restoredProfile.status, 200);

  const invalidProfile = await request("/api/admin/profile", {
    method: "PUT",
    headers,
    body: JSON.stringify({ name: "Updated Test Admin", email: "not-an-email" }),
  });
  assert.equal(invalidProfile.status, 400);
});

test("keeps password-reset responses sanitized when mail delivery is not configured", async () => {
  const unavailable = await request("/api/admin/password/forgot", {
    ip: "198.51.100.230",
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), {
    error: "Password reset is not available. Contact the site administrator.",
  });

  const invalidToken = await request("/api/admin/password/reset", {
    ip: "198.51.100.231",
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      token: "invalid",
      newPassword: "a-new-admin-password-123",
      confirmPassword: "a-new-admin-password-123",
    }),
  });
  assert.equal(invalidToken.status, 400);
  assert.deepEqual(await invalidToken.json(), {
    error: "This reset link is invalid or has expired.",
  });
});

test("does not provide local-data fallback for authenticated database backups", async () => {
  const response = await login("198.51.100.215");
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const backupList = await request("/api/admin/database-backups", {
    ip: "198.51.100.215",
    headers: { Cookie: cookie },
  });
  assert.equal(backupList.status, 503);
  assert.equal(backupList.headers.get("cache-control"), "no-store");
  assert.deepEqual(await backupList.json(), { error: "Database backup service is unavailable." });
});

test("serves Admin portal data in one private response", async () => {
  const response = await login("198.51.100.216");
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const portal = await request("/api/admin/portal-data", {
    ip: "198.51.100.216",
    headers: { Cookie: cookie },
  });
  assert.equal(portal.status, 200);
  assert.equal(portal.headers.get("cache-control"), "no-store");
  const body = await portal.json();
  for (const key of ["content", "states", "attractions", "leads"]) {
    assert.ok(Object.hasOwn(body, key), `Admin portal response is missing ${key}`);
  }
});

test("tracks anonymous page views and serves authenticated date-filtered analytics", async () => {
  const clientIp = "198.51.100.220";
  const unauthenticated = await request("/api/admin/analytics");
  assert.equal(unauthenticated.status, 401);

  const pageView = {
    eventId: "11111111-1111-4111-8111-111111111111",
    visitorId: "22222222-2222-4222-8222-222222222222",
    sessionId: "33333333-3333-4333-8333-333333333333",
    pagePath: "/domestic?trip=lake-tour&search=ignored",
    pageTitle: "Domestic Trips",
    referrer: "https://search.example/results?private=ignored",
    deviceCategory: "desktop",
    destinationType: "destination",
    destinationId: "lake-tour",
  };
  const firstView = await request("/api/analytics/page-view", {
    ip: clientIp,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(pageView),
  });
  assert.equal(firstView.status, 202);
  assert.deepEqual(await firstView.json(), { tracked: true });

  const duplicateView = await request("/api/analytics/page-view", {
    ip: clientIp,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(pageView),
  });
  assert.equal(duplicateView.status, 202);

  const secondView = await request("/api/analytics/page-view", {
    ip: clientIp,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...pageView,
      eventId: "44444444-4444-4444-8444-444444444444",
      pagePath: "/about",
      destinationType: null,
      destinationId: null,
      referrer: "",
    }),
  });
  assert.equal(secondView.status, 202);

  const invalidView = await request("/api/analytics/page-view", {
    ip: clientIp,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...pageView, pagePath: "/admin/login" }),
  });
  assert.equal(invalidView.status, 400);

  const loginResponse = await login(clientIp);
  assert.equal(loginResponse.status, 200);
  const cookie = loginResponse.headers.get("set-cookie").split(";")[0];
  const today = new Date().toISOString().slice(0, 10);
  const range = new URLSearchParams({ from: today, to: today, interval: "daily" });
  const dashboardResponse = await request(`/api/admin/analytics?${range}`, {
    ip: clientIp,
    headers: { Cookie: cookie },
  });
  assert.equal(dashboardResponse.status, 200);
  assert.equal(dashboardResponse.headers.get("cache-control"), "no-store");
  const dashboard = await dashboardResponse.json();
  assert.deepEqual(dashboard.totals, { totalVisitors: 1, uniqueVisitors: 1, pageViews: 2 });
  assert.equal(dashboard.popularPages[0].path, "/about");
  assert.equal(dashboard.popularDestinations[0].id, "lake-tour");
  assert.ok(dashboard.trafficSources.some((source) => source.source === "https://search.example"));
  assert.doesNotMatch(JSON.stringify(dashboard), /22222222-2222-4222-8222-222222222222/);
  assert.doesNotMatch(JSON.stringify(dashboard), /33333333-3333-4333-8333-333333333333/);

  const invalidDateRange = await request("/api/admin/analytics?from=2026-02-31&to=2026-03-01", {
    ip: clientIp,
    headers: { Cookie: cookie },
  });
  assert.equal(invalidDateRange.status, 400);
});

test("locks login after five failed attempts", async () => {
  const clientIp = "198.51.100.20";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await request("/api/admin/login", {
      ip: clientIp,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ loginId: adminLoginId, password: "incorrect-password" }),
    });
    assert.equal(response.status, 401);
  }
  assert.equal((await login(clientIp)).status, 429);
});

test("limits public lead submissions per client IP", async () => {
  const clientIp = "198.51.100.31";
  for (let submission = 0; submission < 5; submission += 1) {
    const response = await submitLead(clientIp, {
      name: `Rate limit test ${submission}`,
      phone: `98765432${String(submission).padStart(2, "0")}`,
    });
    assert.equal(response.status, 201);
  }
  const blocked = await submitLead(clientIp, { name: "Rate limit overflow" });
  assert.equal(blocked.status, 429);
});

test("coalesces identical lead submissions", async () => {
  const clientIp = "198.51.100.32";
  const first = await submitLead(clientIp, { name: "Duplicate test" });
  const second = await submitLead(clientIp, { name: "Duplicate test" });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal((await first.json()).leadId, (await second.json()).leadId);
});

test("validates optional customer email and persists delivery status without changing lead response", async () => {
  const clientIp = "198.51.100.33";
  const invalid = await submitLead(clientIp, {
    name: "Email validation",
    phone: "9876543233",
    customFields: { email: "not-an-email" },
  });
  assert.equal(invalid.status, 400);

  const leadPayload = {
    name: "Notification persistence",
    phone: "9876543234",
    destination: "Test destination",
    travelDate: "2027-01-10",
    travelers: "2 Adults",
    deliveryMethod: "whatsapp",
    customFields: { email: "customer@example.com", message: "Please call after 5 PM." },
  };
  const submitted = await submitLead(clientIp, leadPayload);
  assert.equal(submitted.status, 201);
  const body = await submitted.json();
  assert.deepEqual(Object.keys(body).sort(), ["leadId", "message"]);
  const duplicate = await submitLead(clientIp, leadPayload);
  assert.equal(duplicate.status, 201);
  assert.equal((await duplicate.json()).leadId, body.leadId);

  const authenticated = await login("198.51.100.34");
  assert.equal(authenticated.status, 200);
  const cookie = authenticated.headers.get("set-cookie").split(";")[0];
  const savedLeadsResponse = await request("/api/admin/leads", {
    ip: "198.51.100.34",
    headers: { Cookie: cookie },
  });
  assert.equal(savedLeadsResponse.status, 200);
  const matchingLeads = (await savedLeadsResponse.json()).filter((lead) => lead.id === body.leadId);
  assert.equal(matchingLeads.length, 1);
  assert.equal(matchingLeads[0].customFields.email, "customer@example.com");
  assert.equal(matchingLeads[0].adminEmailStatus, "not_configured");
  assert.equal(matchingLeads[0].customerEmailStatus, "not_configured");

  const retried = await request(`/api/admin/leads/${body.leadId}/retry-email`, {
    ip: "198.51.100.34",
    method: "POST",
    headers: { Cookie: cookie },
  });
  assert.equal(retried.status, 200);
  assert.deepEqual(await retried.json(), {
    leadId: body.leadId,
    adminEmailStatus: "not_configured",
    customerEmailStatus: "not_configured",
  });
});

test("rejects invalid uploaded file signatures", async () => {
  const authenticated = await login("198.51.100.40");
  assert.equal(authenticated.status, 200);
  const cookie = authenticated.headers.get("set-cookie").split(";")[0];
  const upload = await request("/api/admin/uploads", {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "image/png" },
    body: Buffer.from("not a png file"),
  });
  assert.equal(upload.status, 400);
  assert.match((await upload.json()).error, /valid JPEG, PNG, WebP/);
});

test("does not save new uploads to disk when TiDB is unavailable", async () => {
  const uploadDirectory = path.join(repositoryRoot, "frontend", "public", "uploads");
  const listFiles = async () => {
    try {
      return (await readdir(uploadDirectory)).sort();
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  };
  const filesBefore = await listFiles();
  const authenticated = await login("198.51.100.41");
  assert.equal(authenticated.status, 200);
  const cookie = authenticated.headers.get("set-cookie").split(";")[0];
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
  const upload = await request("/api/admin/uploads", {
    ip: "198.51.100.41",
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "image/jpeg" },
    body: jpeg,
  });

  assert.equal(upload.status, 503);
  assert.deepEqual(await upload.json(), { error: "Media storage is temporarily unavailable." });
  assert.deepEqual(await listFiles(), filesBefore);
});

test("enforces the 25 MB upload limit in the HTTP body parser", async () => {
  const authenticated = await login("198.51.100.42");
  assert.equal(authenticated.status, 200);
  const cookie = authenticated.headers.get("set-cookie").split(";")[0];
  const upload = await request("/api/admin/uploads", {
    ip: "198.51.100.42",
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "image/jpeg" },
    body: Buffer.alloc(MAX_MEDIA_UPLOAD_BYTES + 1),
  });

  assert.equal(upload.status, 413);
  assert.deepEqual(await upload.json(), { error: "Request is too large." });
});

test("continues serving existing local uploads through the filesystem fallback", async (t) => {
  const uploadDirectory = path.join(repositoryRoot, "frontend", "public", "uploads");
  let files;
  try {
    files = await readdir(uploadDirectory);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    t.skip("No local upload fixture is present in this checkout.");
    return;
  }
  const filename = files.find((item) => /\.(?:jpg|png|webp|mp4|webm)$/i.test(item));
  if (!filename) {
    t.skip("No local upload fixture is present in this checkout.");
    return;
  }
  const fileInfo = await stat(path.join(uploadDirectory, filename));
  const response = await request(`/uploads/${encodeURIComponent(filename)}`, { method: "HEAD" });

  assert.equal(response.status, 200);
  assert.equal(Number(response.headers.get("content-length")), fileInfo.size);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
});

test("restricts cross-origin requests to the configured allowlist", async () => {
  const allowed = await request("/api/health", { headers: { Origin: allowedOrigin } });
  assert.equal(allowed.headers.get("access-control-allow-origin"), allowedOrigin);

  const rejected = await request("/api/health", { headers: { Origin: "https://attacker.example" } });
  assert.equal(rejected.status, 403);
  assert.equal(rejected.headers.get("access-control-allow-origin"), null);
});

test("returns sanitized Admin content errors", async () => {
  const authenticated = await login("198.51.100.50");
  assert.equal(authenticated.status, 200);
  const cookie = authenticated.headers.get("set-cookie").split(";")[0];
  const response = await request("/api/admin/content", {
    method: "PUT",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.deepEqual(body, { error: "Content could not be saved." });
  assert.doesNotMatch(JSON.stringify(body), /SQL|database|stack|backend|Content field/iu);
});

test("gracefully closes the HTTP listener and database pool once", async () => {
  const operations = [];
  const server = {
    close(callback) {
      operations.push("http");
      setImmediate(callback);
    },
  };
  const shutdown = createGracefulShutdown(
    server,
    async () => { operations.push("database"); },
    { log: () => {}, error: () => {} },
    1000,
  );

  await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT")]);
  assert.deepEqual(operations, ["http", "database"]);
});
