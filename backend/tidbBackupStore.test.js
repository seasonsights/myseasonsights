import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  listTiDBDatabaseBackups,
  readTiDBDatabaseBackup,
  streamTiDBDatabaseBackup,
  restoreTiDBDatabaseBackup,
} from "./tidbBackupStore.js";
import { BACKUP_FORMAT, BACKUP_TABLES, BACKUP_VERSION } from "./databaseBackup.js";

function payloadChecksum(payload) {
  const hash = createHash("sha256");
  const write = (value) => {
    if (value === null || typeof value !== "object") {
      hash.update(JSON.stringify(value));
      return;
    }
    if (Array.isArray(value)) {
      hash.update("[");
      value.forEach((item, index) => {
        if (index) hash.update(",");
        write(item);
      });
      hash.update("]");
      return;
    }
    hash.update("{");
    let first = true;
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      if (!first) hash.update(",");
      first = false;
      hash.update(JSON.stringify(key));
      hash.update(":");
      write(item);
    }
    hash.update("}");
  };
  write(payload);
  return hash.digest("hex");
}

function makeDocument(id) {
  const tables = Object.fromEntries(BACKUP_TABLES.map((table) => [
    table,
    {
      schema: `CREATE TABLE \`${table}\` (
  \`id\` int NOT NULL,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB`,
      rows: [],
    },
  ]));
  const payload = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    id,
    createdAt: "2026-01-01T00:00:00.000Z",
    tables,
  };
  return { ...payload, checksum: payloadChecksum(payload) };
}

function createFakePool({ corruptChunk = false, missing = false } = {}) {
  const id = "20260101T000000-000Z-12345678-1234-1234-1234-123456789abc";
  const document = makeDocument(id);
  const bytes = Buffer.from(`${JSON.stringify(document)}\n`, "utf8");
  const chunk = corruptChunk ? Buffer.from(`${bytes.toString("utf8").slice(0, -2)}CORRUPTED`) : bytes;
  return {
    id,
    document,
    async execute(sql, values = []) {
      if (sql.includes("FROM database_backups")) {
        if (missing) return [[], []];
        return [[{
          backup_id: id,
          format: BACKUP_FORMAT,
          version: BACKUP_VERSION,
          created_at: new Date(document.createdAt),
          size_bytes: chunk.length,
          checksum: createHash("sha256").update(chunk).digest("hex"),
          status: "ready",
          table_counts: JSON.stringify({ regions: 1 }),
          media_count: 0,
        }], []];
      }
      if (sql.includes("FROM database_backup_blobs")) {
        return [[{
          chunk_index: 0,
          chunk_size: chunk.length,
          chunk_sha256: createHash("sha256").update(chunk).digest("hex"),
          chunk_data: chunk,
        }], []];
      }
      throw new Error(`Unexpected fake backup query: ${sql}`);
    },
  };
}

test("lists TiDB database backups durably", async () => {
  const pool = createFakePool();
  pool.execute = async (sql) => {
    if (sql.includes("FROM database_backups")) {
      return [[{ backup_id: pool.id, created_at: new Date("2026-01-01T00:00:00.000Z"), size_bytes: 500 }], []];
    }
    throw new Error(`Unexpected fake backup query: ${sql}`);
  };
  const result = await listTiDBDatabaseBackups(pool);
  assert.equal(result.length, 1);
  assert.equal(result[0].id, pool.id);
  assert.equal(result[0].sizeBytes, 500);
});

test("reads and validates a complete TiDB backup document", async () => {
  const pool = createFakePool();
  const document = await readTiDBDatabaseBackup(pool, pool.id);
  assert.equal(document.id, pool.id);
  assert.equal(document.format, BACKUP_FORMAT);
  assert.equal(document.version, BACKUP_VERSION);
});

test("rejects missing TiDB backups", async () => {
  const pool = createFakePool({ missing: true });
  await assert.rejects(readTiDBDatabaseBackup(pool, pool.id), (error) => error.status === 404);
});

test("rejects corrupted backup chunk data", async () => {
  const pool = createFakePool({ corruptChunk: true });
  await assert.rejects(readTiDBDatabaseBackup(pool, pool.id), /integrity check failed|invalid/i);
});

test("streams a validated TiDB backup chunk", async () => {
  const pool = createFakePool();
  const chunks = [];
  const result = await streamTiDBDatabaseBackup(pool, pool.id, async (chunk) => chunks.push(chunk));
  assert.equal(result.id, pool.id);
  assert.equal(Buffer.concat(chunks).length, result.sizeBytes);
});

test("requires explicit confirmation for TiDB backup restore", async () => {
  const pool = createFakePool();
  await assert.rejects(
    restoreTiDBDatabaseBackup(pool, pool.id, "RESTORE"),
    /Explicit confirmation/,
  );
});
