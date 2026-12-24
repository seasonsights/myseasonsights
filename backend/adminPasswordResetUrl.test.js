import assert from "node:assert/strict";
import { test } from "node:test";
import { createAdminPasswordResetUrl } from "./adminPasswordResetUrl.js";

test("builds local reset links on the browser origin instead of the API proxy", () => {
  const resetUrl = createAdminPasswordResetUrl({
    requestOrigin: "http://127.0.0.1:5174",
    requestProtocol: "http",
    requestHost: "127.0.0.1:4000",
    token: "test-token",
  });

  assert.equal(resetUrl, "http://127.0.0.1:5174/admin/?resetToken=test-token");
});

test("uses a safe local referer origin when Origin is unavailable", () => {
  const resetUrl = createAdminPasswordResetUrl({
    requestReferer: "http://localhost:5173/admin/?forgot=1",
    requestProtocol: "http",
    requestHost: "localhost:4000",
    token: "test-token",
  });

  assert.equal(resetUrl, "http://localhost:5173/admin/?resetToken=test-token");
});

test("rejects unconfigured non-local reset origins", () => {
  assert.throws(() => createAdminPasswordResetUrl({
    requestOrigin: "https://attacker.example",
    requestProtocol: "http",
    requestHost: "127.0.0.1:4000",
    token: "test-token",
  }), { code: "PUBLIC_SITE_URL_NOT_ALLOWED" });
});

test("requires a configured, allowed HTTPS origin in production", () => {
  assert.throws(() => createAdminPasswordResetUrl({
    requestOrigin: "https://admin.example",
    token: "test-token",
    isProduction: true,
    allowedOrigins: new Set(["https://admin.example"]),
  }), { code: "PUBLIC_SITE_URL_REQUIRED" });

  assert.equal(createAdminPasswordResetUrl({
    configuredOrigin: "https://admin.example",
    requestOrigin: "https://attacker.example",
    token: "test-token",
    isProduction: true,
    allowedOrigins: new Set(["https://admin.example"]),
  }), "https://admin.example/admin/?resetToken=test-token");
});
