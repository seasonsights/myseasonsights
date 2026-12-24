import assert from "node:assert/strict";
import { scryptSync } from "node:crypto";
import { test } from "node:test";
import {
  adminPasswordResetLifetimeMs,
  createAdminPasswordCredential,
  createAdminPasswordResetWorkflow,
  hashAdminPasswordResetToken,
} from "./adminPasswordReset.js";

function createMemoryResetStore(now) {
  let reset = null;
  return {
    async saveResetToken(value) {
      reset = value;
    },
    async clearResetToken() {
      reset = null;
    },
    async consumeResetToken(tokenHash, credential) {
      if (!reset || reset.expiresAt <= now() || reset.tokenHash !== tokenHash) return false;
      reset = null;
      this.credential = credential;
      return true;
    },
    get reset() {
      return reset;
    },
    credential: null,
  };
}

test("issues single-use, expiring reset links and stores only a token hash", async () => {
  let currentTime = Date.parse("2026-12-24T00:00:00.000Z");
  const now = () => currentTime;
  const store = createMemoryResetStore(now);
  const sentEmails = [];
  const workflow = createAdminPasswordResetWorkflow({
    store,
    mailer: { async sendAdminPasswordReset(email) { sentEmails.push(email); } },
    now,
    createToken: () => "A".repeat(43),
  });
  const initialCredential = createAdminPasswordCredential("old-admin-password-123");

  await workflow.requestReset(
    initialCredential,
    (token) => `https://admin.example/reset?resetToken=${token}`,
    "profile-admin@example.com",
  );

  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0].to, "profile-admin@example.com");
  assert.equal(sentEmails[0].expiresInMinutes, 30);
  assert.equal(store.reset.tokenHash, hashAdminPasswordResetToken("A".repeat(43)));
  assert.notEqual(store.reset.tokenHash, "A".repeat(43));
  assert.equal(store.reset.expiresAt, currentTime + adminPasswordResetLifetimeMs);

  await assert.rejects(
    workflow.resetPassword({
      token: "A".repeat(43),
      newPassword: "new-admin-password-123",
      confirmPassword: "different-password-123",
    }),
    { code: "PASSWORD_MISMATCH" },
  );
  const credential = await workflow.resetPassword({
    token: "A".repeat(43),
    newPassword: "new-admin-password-123",
    confirmPassword: "new-admin-password-123",
  });
  assert.equal(store.credential.hash, credential.hash);
  assert.equal(
    scryptSync("new-admin-password-123", Buffer.from(credential.salt, "hex"), 64).toString("hex"),
    credential.hash,
  );
  await assert.rejects(
    workflow.resetPassword({
      token: "A".repeat(43),
      newPassword: "another-admin-password-123",
      confirmPassword: "another-admin-password-123",
    }),
    { code: "INVALID_RESET_TOKEN" },
  );
});

test("rejects expired links and clears a token when reset email delivery fails", async () => {
  let currentTime = Date.parse("2026-12-24T00:00:00.000Z");
  const now = () => currentTime;
  const store = createMemoryResetStore(now);
  const workflow = createAdminPasswordResetWorkflow({
    store,
    mailer: { async sendAdminPasswordReset() { throw new Error("SMTP failure"); } },
    now,
    createToken: () => "B".repeat(43),
  });

  await assert.rejects(
    workflow.requestReset(
      createAdminPasswordCredential("old-admin-password-123"),
      () => "https://admin.example/reset",
      "admin@example.com",
    ),
    /SMTP failure/,
  );
  assert.equal(store.reset, null);

  const deliveryWorkflow = createAdminPasswordResetWorkflow({
    store,
    mailer: { async sendAdminPasswordReset() {} },
    now,
    createToken: () => "C".repeat(43),
  });
  await deliveryWorkflow.requestReset(
    createAdminPasswordCredential("old-admin-password-123"),
    () => "https://admin.example/reset",
    "admin@example.com",
  );
  currentTime += adminPasswordResetLifetimeMs + 1;
  await assert.rejects(
    deliveryWorkflow.resetPassword({
      token: "C".repeat(43),
      newPassword: "new-admin-password-123",
      confirmPassword: "new-admin-password-123",
    }),
    { code: "INVALID_RESET_TOKEN" },
  );
});
