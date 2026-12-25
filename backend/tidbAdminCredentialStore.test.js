import assert from "node:assert/strict";
import { test } from "node:test";
import { createAdminCredentialRepository } from "./tidbStore.js";

test("stores Admin credential hashes and reset token hashes, never raw tokens", async () => {
  const statements = [];
  const credential = {
    algorithm: "scrypt",
    loginId: "season-admin",
    salt: "a".repeat(32),
    hash: "b".repeat(128),
    adminName: "SeasonSights Admin",
    adminEmail: "admin@example.com",
  };
  const tokenHash = "c".repeat(64);
  const database = {
    async execute(sql, parameters = []) {
      statements.push({ sql, parameters });
      if (sql.startsWith("SELECT login_id, password_salt")) {
        return [[{
          login_id: credential.loginId,
          password_salt: credential.salt,
          password_hash: credential.hash,
          admin_name: credential.adminName,
          admin_email: credential.adminEmail,
        }], []];
      }
      if (sql.startsWith("SELECT login_id, admin_name")) {
        return [[{
          login_id: credential.loginId,
          admin_name: credential.adminName,
          admin_email: credential.adminEmail,
        }], []];
      }
      return [{ affectedRows: 1 }, []];
    },
    async getConnection() {
      return {
        async beginTransaction() { statements.push({ sql: "BEGIN" }); },
        async execute(sql, parameters = []) {
          statements.push({ sql, parameters });
          if (sql.startsWith("SELECT id")) return [[{ id: 1 }], []];
          return [{ affectedRows: 1 }, []];
        },
        async commit() { statements.push({ sql: "COMMIT" }); },
        async rollback() { statements.push({ sql: "ROLLBACK" }); },
        release() { statements.push({ sql: "RELEASE" }); },
      };
    },
  };
  const repository = createAdminCredentialRepository(database);

  assert.deepEqual(await repository.getCredential(), credential);
  assert.deepEqual(await repository.getProfile(), {
    loginId: credential.loginId,
    name: credential.adminName,
    email: credential.adminEmail,
  });
  await repository.saveCredential(credential);
  await repository.saveResetToken(credential, tokenHash, new Date("2026-12-24T00:30:00.000Z"));
  assert.equal(await repository.consumeResetToken(tokenHash, credential), true);
  await repository.saveProfile({
    loginId: "updated-admin",
    name: "Updated Admin",
    email: "updated@example.com",
  }, credential);

  const resetInsert = statements.find(({ sql, parameters }) =>
    sql.startsWith("INSERT") && sql.includes("reset_token_hash") && parameters.length === 7);
  assert.ok(resetInsert);
  assert.equal(resetInsert.parameters[5], tokenHash);
  assert.ok(statements.some(({ sql, parameters }) => sql.startsWith("INSERT") &&
    sql.includes("admin_name") && parameters.includes("updated-admin") &&
    parameters.includes("updated@example.com")));
  assert.ok(statements.some(({ sql, parameters }) => sql.startsWith("INSERT") &&
    sql.includes("login_id") && parameters[0] === credential.loginId));
  assert.equal(JSON.stringify(statements).includes("raw-reset-token"), false);
  assert.ok(statements.some(({ sql }) => sql === "COMMIT"));
  assert.match(statements.find(({ sql }) => sql.startsWith("UPDATE admin_credentials"))?.sql || "", /reset_token_hash = NULL/);
});

test("rolls back invalid or expired reset-token transactions", async () => {
  const statements = [];
  const repository = createAdminCredentialRepository({
    async execute() { return [[], []]; },
    async getConnection() {
      return {
        async beginTransaction() { statements.push("BEGIN"); },
        async execute(sql) {
          statements.push(sql);
          return [[], []];
        },
        async commit() { statements.push("COMMIT"); },
        async rollback() { statements.push("ROLLBACK"); },
        release() { statements.push("RELEASE"); },
      };
    },
  });

  assert.equal(await repository.consumeResetToken("d".repeat(64), {
    salt: "e".repeat(32),
    hash: "f".repeat(128),
  }), false);
  assert.ok(statements.includes("ROLLBACK"));
  assert.ok(!statements.includes("COMMIT"));
  assert.ok(!statements.some((sql) => sql.startsWith("UPDATE admin_credentials")));
  assert.ok(statements.includes("RELEASE"));
});

test("supports legacy credential rows with an uninitialized login ID without changing their hashes", async () => {
  const repository = createAdminCredentialRepository({
    async execute(sql) {
      if (sql.startsWith("SELECT login_id, password_salt")) {
        return [[{
          login_id: null,
          password_salt: "a".repeat(32),
          password_hash: "b".repeat(128),
          admin_name: "Legacy Admin",
          admin_email: "legacy@example.com",
        }], []];
      }
      return [[], []];
    },
  });

  assert.deepEqual(await repository.getCredential(), {
    algorithm: "scrypt",
    loginId: "",
    salt: "a".repeat(32),
    hash: "b".repeat(128),
    adminName: "Legacy Admin",
    adminEmail: "legacy@example.com",
  });
});

test("propagates duplicate login ID violations for the API to handle safely", async () => {
  const duplicateError = Object.assign(new Error("duplicate entry"), { code: "ER_DUP_ENTRY" });
  const repository = createAdminCredentialRepository({
    async execute() { throw duplicateError; },
  });

  await assert.rejects(
    repository.saveProfile(
      { loginId: "already-used", name: "Admin", email: "admin@example.com" },
      { loginId: "old-admin", salt: "a".repeat(32), hash: "b".repeat(128) },
    ),
    (error) => error === duplicateError,
  );
});
