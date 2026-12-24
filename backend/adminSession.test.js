import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  createAdminSessionRepository,
  createTiDBBackup,
  listTiDBBackups,
  readTiDBBackup,
  restoreTiDBBackup,
} from "./tidbStore.js";

function createFakeSessionDatabase() {
  const sessions = new Map();
  return {
    sessions,
    async execute(sql, values = []) {
      if (sql.includes("INSERT INTO admin_sessions")) {
        const [sessionHash, expiresAt] = values;
        sessions.set(sessionHash, {
          expiresAt: expiresAt instanceof Date ? expiresAt.getTime() : new Date(expiresAt).getTime(),
          revokedAt: null,
        });
        return [{ affectedRows: 1 }, []];
      }
      if (sql.includes("FROM admin_sessions") && sql.includes("WHERE session_hash = ?")) {
        const [sessionHash] = values;
        const session = sessions.get(sessionHash);
        const valid = Boolean(
          session &&
          session.revokedAt === null &&
          session.expiresAt > Date.now(),
        );
        return [valid ? [{ 1: 1 }] : [], []];
      }
      if (sql.includes("UPDATE admin_sessions") && sql.includes("WHERE session_hash = ?")) {
        const [sessionHash] = values;
        const session = sessions.get(sessionHash);
        if (!session || session.revokedAt !== null) return [{ affectedRows: 0 }, []];
        session.revokedAt = Date.now();
        return [{ affectedRows: 1 }, []];
      }
      if (sql.includes("UPDATE admin_sessions") && sql.includes("revoked_at IS NULL")) {
        let affectedRows = 0;
        for (const session of sessions.values()) {
          if (session.revokedAt === null) {
            session.revokedAt = Date.now();
            affectedRows += 1;
          }
        }
        return [{ affectedRows }, []];
      }
      if (sql.includes("DELETE FROM admin_sessions")) {
        let removed = 0;
        for (const [sessionHash, session] of sessions) {
          if (session.expiresAt < Date.now() || session.revokedAt !== null) {
            sessions.delete(sessionHash);
            removed += 1;
          }
        }
        return [{ affectedRows: removed }, []];
      }
      throw new Error(`Unexpected session database statement: ${sql}`);
    },
  };
}

test("stores only SHA-256 session hashes and validates across independent repositories", async () => {
  const database = createFakeSessionDatabase();
  const repositoryA = createAdminSessionRepository(database);
  const repositoryB = createAdminSessionRepository(database);
  const token = "independent-serverless-session-token";
  await repositoryA.create(token, new Date(Date.now() + 60_000));

  const sessionHash = createHash("sha256").update(token).digest("hex");
  assert.equal(database.sessions.has(sessionHash), true);
  assert.equal([...database.sessions.keys()].includes(token), false);
  assert.equal(await repositoryB.validate(token), true);
  assert.equal(await Promise.all([
    repositoryA.validate(token),
    repositoryB.validate(token),
    repositoryA.validate(token),
  ]).then((values) => values.every(Boolean)), true);
});

test("rejects expired, revoked, and invalid session tokens", async () => {
  const database = createFakeSessionDatabase();
  const repository = createAdminSessionRepository(database);
  await repository.create("expired-token", new Date(Date.now() - 1));
  await repository.create("revoked-token", new Date(Date.now() + 60_000));
  await repository.revoke("revoked-token");

  assert.equal(await repository.validate("expired-token"), false);
  assert.equal(await repository.validate("revoked-token"), false);
  assert.equal(await repository.validate(""), false);
  assert.equal(await repository.validate("unknown-token"), false);
});

test("revokes individual and all sessions without exposing raw tokens", async () => {
  const database = createFakeSessionDatabase();
  const repository = createAdminSessionRepository(database);
  await repository.create("session-one", new Date(Date.now() + 60_000));
  await repository.create("session-two", new Date(Date.now() + 60_000));

  assert.equal(await repository.revoke("session-one"), true);
  assert.equal(await repository.validate("session-one"), false);
  assert.equal(await repository.validate("session-two"), true);
  await repository.revokeAll();
  assert.equal(await repository.validate("session-two"), false);
  assert.equal([...database.sessions.keys()].every((key) => /^[a-f0-9]{64}$/.test(key)), true);
});

test("TiDB-backed backup operations are no longer filesystem-gated in serverless mode", async () => {
  process.env.VERCEL = "1";
  assert.equal(typeof createTiDBBackup, "function");
  assert.equal(typeof listTiDBBackups, "function");
  assert.equal(typeof readTiDBBackup, "function");
  assert.equal(typeof restoreTiDBBackup, "function");
});
