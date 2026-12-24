import assert from "node:assert/strict";
import { test } from "node:test";
import {
  persistTiDBMedia,
  readTiDBMediaChunkById,
  readTiDBMediaMetadataByUrlKey,
} from "./tidbStore.js";

const media = {
  mediaId: "123e4567-e89b-42d3-a456-426614174000",
  urlKey: "123e4567-e89b-42d3-a456-426614174001.jpg",
  fileName: "123e4567-e89b-42d3-a456-426614174001.jpg",
  contentType: "image/jpeg",
  mediaType: "image",
  byteLength: 12,
  sha256: "a".repeat(64),
  fileData: Buffer.from([0xff, 0xd8, 0xff, 0, 1, 2, 3, 4, 5, 6, 7, 8]),
};

function createRecordingPool({ failOn } = {}) {
  const statements = [];
  const connection = {
    async beginTransaction() {
      statements.push({ kind: "begin" });
    },
    async execute(sql, parameters = []) {
      statements.push({ kind: "execute", sql, parameters });
      if (failOn && sql.startsWith(failOn.prefix)) throw failOn.error;
      return [{ affectedRows: 1 }, []];
    },
    async commit() {
      statements.push({ kind: "commit" });
    },
    async rollback() {
      statements.push({ kind: "rollback" });
    },
    release() {
      statements.push({ kind: "release" });
    },
  };
  return {
    statements,
    pool: {
      async getConnection() {
        return connection;
      },
    },
  };
}

test("stores media metadata and Buffer atomically with parameterized statements", async () => {
  const { pool, statements } = createRecordingPool();

  await persistTiDBMedia(pool, media);

  const inserts = statements.filter(({ kind }) => kind === "execute");
  assert.equal(inserts.length, 2);
  assert.match(inserts[0].sql, /INSERT INTO media_assets/);
  assert.match(inserts[0].sql, /VALUES \(\?, \?, \?, \?, \?, \?, \?\)/);
  assert.deepEqual(inserts[0].parameters, [
    media.mediaId,
    media.urlKey,
    media.fileName,
    media.contentType,
    media.mediaType,
    media.byteLength,
    media.sha256,
  ]);
  assert.match(inserts[1].sql, /INSERT INTO media_asset_blobs/);
  assert.equal(inserts[1].parameters[0], media.mediaId);
  assert.deepEqual(inserts[1].parameters[1], media.fileData);
  assert.ok(statements.some(({ kind }) => kind === "begin"));
  assert.ok(statements.some(({ kind }) => kind === "commit"));
  assert.ok(statements.some(({ kind }) => kind === "release"));
  assert.ok(!statements.some(({ kind }) => kind === "rollback"));
});

test("rolls back metadata when BLOB insertion fails", async () => {
  const failure = Object.assign(new Error("simulated BLOB insert failure"), { code: "ER_DATA_TOO_LONG" });
  const { pool, statements } = createRecordingPool({
    failOn: { prefix: "INSERT INTO media_asset_blobs", error: failure },
  });

  await assert.rejects(persistTiDBMedia(pool, media), (error) => error === failure);
  assert.ok(statements.some(({ kind }) => kind === "rollback"));
  assert.ok(!statements.some(({ kind }) => kind === "commit"));
  assert.ok(statements.some(({ kind }) => kind === "release"));
});

test("rolls back duplicate URL keys without attempting the BLOB insert", async () => {
  const duplicate = Object.assign(new Error("simulated unique-key conflict"), { code: "ER_DUP_ENTRY" });
  const { pool, statements } = createRecordingPool({
    failOn: { prefix: "INSERT INTO media_assets", error: duplicate },
  });

  await assert.rejects(persistTiDBMedia(pool, media), (error) => error === duplicate);
  assert.ok(statements.some(({ kind }) => kind === "rollback"));
  assert.ok(!statements.some(({ kind, sql }) => kind === "execute" && sql.startsWith("INSERT INTO media_asset_blobs")));
  assert.ok(statements.some(({ kind }) => kind === "release"));
});

test("retrieves media metadata by its unique URL key without selecting the BLOB", async () => {
  const statements = [];
  const pool = {
    async execute(sql, parameters) {
      statements.push({ sql, parameters });
      return [[{
        media_id: media.mediaId,
        url_key: media.urlKey,
        file_name: media.fileName,
        content_type: media.contentType,
        media_type: media.mediaType,
        byte_length: String(media.byteLength),
        sha256: media.sha256,
      }], []];
    },
  };

  const result = await readTiDBMediaMetadataByUrlKey(pool, media.urlKey);

  assert.equal(statements.length, 1);
  assert.match(statements[0].sql, /WHERE url_key = \?/);
  assert.doesNotMatch(statements[0].sql, /file_data/);
  assert.deepEqual(statements[0].parameters, [media.urlKey]);
  assert.equal(result.mediaId, media.mediaId);
  assert.equal(result.urlKey, media.urlKey);
  assert.equal(result.fileName, media.fileName);
  assert.equal(result.contentType, media.contentType);
  assert.equal(result.mediaType, media.mediaType);
  assert.equal(result.byteLength, String(media.byteLength));
  assert.equal(result.sha256, media.sha256);
});

test("retrieves only a parameterized BLOB substring for bounded media delivery", async () => {
  const statements = [];
  const expected = media.fileData.subarray(3, 8);
  const pool = {
    async execute(sql, parameters) {
      statements.push({ sql, parameters });
      return [[{ file_data: expected }], []];
    },
  };

  const result = await readTiDBMediaChunkById(pool, media.mediaId, 3, 5);

  assert.match(statements[0].sql, /SUBSTRING\(file_data, \?, \?\)/);
  assert.deepEqual(statements[0].parameters, [4, 5, media.mediaId]);
  assert.deepEqual(result, expected);
});
