import assert from "node:assert/strict";
import { test } from "node:test";
import { createAdminCredentialRepository } from "./tidbStore.js";

test("stores Admin credential hashes and reset token hashes, never raw tokens", async () => {
  const statements = [];
  const credential = {
    algorithm: "scrypt",
    salt: "a".repeat(32),
    hash: "b".repeat(128),
    adminName: "SeasonSights Admin",
    adminEmail: "admin@example.com",
  };
  const tokenHash = "c".repeat(64);
  const database = {
    async execute(sql, parameters = []) {
      statements.push({ sql, parameters });
      if (sql.startsWith("SELECT password_salt")) {
        return [[{
          password_salt: credential.salt,
          password_hash: credential.hash,
          admin_name: credential.adminName,
          admin_email: credential.adminEmail,
        }], []];
      }
      if (sql.startsWith("SELECT admin_name")) {
        return [[{ admin_name: credential.adminName, admin_email: credential.adminEmail }], []];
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
  assert.deepEqual(await repository.getProfile(), { name: credential.adminName, email: credential.adminEmail });
  await repository.saveCredential(credential);
  await repository.saveResetToken(credential, tokenHash, new Date("2026-12-24T00:30:00.000Z"));
  assert.equal(await repository.consumeResetToken(tokenHash, credential), true);
  await repository.saveProfile({ name: "Updated Admin", email: "updated@example.com" }, credential);

  const resetInsert = statements.find(({ sql, parameters }) =>
    sql.startsWith("INSERT") && sql.includes("reset_token_hash") && parameters.length === 6);
  assert.ok(resetInsert);
  assert.equal(resetInsert.parameters[4], tokenHash);
  assert.ok(statements.some(({ sql, parameters }) => sql.startsWith("INSERT") &&
    sql.includes("admin_name") && parameters.includes("updated@example.com")));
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
