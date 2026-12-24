import { createHash, randomBytes, scryptSync } from "node:crypto";

export const adminPasswordResetLifetimeMs = 30 * 60 * 1000;

export function createAdminPasswordCredential(password) {
  const salt = randomBytes(16);
  return {
    algorithm: "scrypt",
    salt: salt.toString("hex"),
    hash: scryptSync(password, salt, 64).toString("hex"),
  };
}

export function hashAdminPasswordResetToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function resetError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.status = 400;
  return error;
}

export function createAdminPasswordResetWorkflow({
  store,
  mailer,
  now = () => Date.now(),
  createToken = () => randomBytes(32).toString("base64url"),
}) {
  return {
    async requestReset(credential, buildResetUrl, recipient) {
      const token = createToken();
      const tokenHash = hashAdminPasswordResetToken(token);
      const expiresAt = now() + adminPasswordResetLifetimeMs;
      const resetUrl = buildResetUrl(token);

      await store.saveResetToken({ credential, tokenHash, expiresAt });
      try {
        await mailer.sendAdminPasswordReset({
          to: recipient,
          resetUrl,
          expiresInMinutes: adminPasswordResetLifetimeMs / 60_000,
        });
      } catch (error) {
        try {
          await store.clearResetToken();
        } catch (clearError) {
          throw new AggregateError(
            [error, clearError],
            "Reset email delivery and reset token cleanup both failed.",
          );
        }
        throw error;
      }
    },

    async resetPassword({ token, newPassword, confirmPassword }) {
      if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
        throw resetError("INVALID_RESET_TOKEN", "This reset link is invalid or has expired.");
      }
      if (typeof newPassword !== "string" || newPassword.length < 12 || newPassword.length > 128) {
        throw resetError("INVALID_PASSWORD", "New password must be between 12 and 128 characters.");
      }
      if (newPassword !== confirmPassword) {
        throw resetError("PASSWORD_MISMATCH", "The passwords do not match.");
      }

      const credential = createAdminPasswordCredential(newPassword);
      const consumed = await store.consumeResetToken(
        hashAdminPasswordResetToken(token),
        credential,
      );
      if (!consumed) {
        throw resetError("INVALID_RESET_TOKEN", "This reset link is invalid or has expired.");
      }
      return credential;
    },
  };
}
