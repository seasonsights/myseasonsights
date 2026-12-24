import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  MEDIA_UPLOAD_CHUNK_BYTES,
  MAX_MEDIA_UPLOAD_BYTES,
  createChunkedMediaUploadHandlers,
  isValidMediaSignature,
} from "./chunkedMediaUpload.js";

function createResponse() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test("initializes a 25 MB upload and returns 2 MB chunk metadata", async () => {
  let cleaned = 0;
  let initiated;
  const handlers = createChunkedMediaUploadHandlers({
    async cleanupUploads() { cleaned += 1; },
    async initiateUpload(upload) { initiated = upload; },
    async storeChunk() { return { status: "stored" }; },
    async completeUpload() { return { status: "incomplete" }; },
    async cancelUpload() {},
  });
  const response = createResponse();
  await handlers.initiate({
    body: {
      contentType: "image/jpeg",
      byteLength: MAX_MEDIA_UPLOAD_BYTES,
      sha256: "0".repeat(64),
    },
  }, response);
  assert.equal(cleaned, 1);
  assert.equal(response.statusCode, 201);
  assert.equal(response.body.chunkSize, MEDIA_UPLOAD_CHUNK_BYTES);
  assert.equal(response.body.chunkCount, Math.ceil(MAX_MEDIA_UPLOAD_BYTES / MEDIA_UPLOAD_CHUNK_BYTES));
  assert.equal(initiated.byteLength, MAX_MEDIA_UPLOAD_BYTES);
  assert.match(response.body.url, /^\/uploads\/[0-9a-f-]{36}\.jpg$/i);
});

test("stores valid JPG chunks, accepts retries, and completes with matching media integrity", async () => {
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
  const uploadId = randomUUID();
  const chunks = new Map();
  const handlers = createChunkedMediaUploadHandlers({
    async cleanupUploads() {},
    async initiateUpload() {},
    async storeChunk(chunk) {
      const existing = chunks.get(chunk.chunkIndex);
      if (existing) {
        return existing.sha256 === chunk.chunkSha256 ? { status: "duplicate" } : { status: "conflict" };
      }
      chunks.set(chunk.chunkIndex, { sha256: chunk.chunkSha256, data: chunk.chunkData });
      return { status: "stored" };
    },
    async completeUpload(id, sha256) {
      if (id !== uploadId) return { status: "missing" };
      if (chunks.size !== 1) return { status: "incomplete" };
      const chunk = [...chunks.values()][0];
      const file = chunk.data;
      if (sha256 !== createHash("sha256").update(file).digest("hex")) return { status: "checksum" };
      if (!isValidMediaSignature("image/jpeg", file)) return { status: "signature" };
      return { status: "completed", response: { url: `/uploads/${uploadId}.jpg`, mimeType: "image/jpeg" } };
    },
    async cancelUpload() {},
  });

  const chunkResponse = createResponse();
  await handlers.chunk({
    body: {
      uploadId,
      chunkIndex: 0,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      data: bytes.toString("base64"),
    },
  }, chunkResponse);
  assert.equal(chunkResponse.statusCode, 200);

  const retryResponse = createResponse();
  await handlers.chunk({
    body: {
      uploadId,
      chunkIndex: 0,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      data: bytes.toString("base64"),
    },
  }, retryResponse);
  assert.equal(retryResponse.statusCode, 200);
  assert.equal(retryResponse.body.duplicate, true);

  const completeResponse = createResponse();
  await handlers.complete({
    body: { uploadId, sha256: createHash("sha256").update(bytes).digest("hex") },
  }, completeResponse);
  assert.equal(completeResponse.statusCode, 201);
  assert.equal(completeResponse.body.mimeType, "image/jpeg");
});

test("rejects invalid chunk checksums, conflicting retries, and expired sessions", async () => {
  const uploadId = randomUUID();
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]);
  const handlers = createChunkedMediaUploadHandlers({
    async cleanupUploads() {},
    async initiateUpload() {},
    async storeChunk() { return { status: "missing" }; },
    async completeUpload() { return { status: "missing" }; },
    async cancelUpload() {},
  });

  const checksumResponse = createResponse();
  await handlers.chunk({
    body: { uploadId, chunkIndex: 0, sha256: "f".repeat(64), data: bytes.toString("base64") },
  }, checksumResponse);
  assert.equal(checksumResponse.statusCode, 400);

  const missingResponse = createResponse();
  await handlers.chunk({
    body: {
      uploadId,
      chunkIndex: 0,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      data: bytes.toString("base64"),
    },
  }, missingResponse);
  assert.equal(missingResponse.statusCode, 404);

  const completeResponse = createResponse();
  await handlers.complete({
    body: { uploadId, sha256: createHash("sha256").update(bytes).digest("hex") },
  }, completeResponse);
  assert.equal(completeResponse.statusCode, 404);
});

test("rejects unsupported MIME and oversized or undersized upload sessions", async () => {
  const handlers = createChunkedMediaUploadHandlers({
    async cleanupUploads() {},
    async initiateUpload() {},
    async storeChunk() { return { status: "stored" }; },
    async completeUpload() { return { status: "incomplete" }; },
    async cancelUpload() {},
  });
  const unsupported = createResponse();
  await handlers.initiate({ body: { contentType: "text/plain", byteLength: 1000 } }, unsupported);
  assert.equal(unsupported.statusCode, 400);

  const oversized = createResponse();
  await handlers.initiate({ body: { contentType: "image/jpeg", byteLength: MAX_MEDIA_UPLOAD_BYTES + 1 } }, oversized);
  assert.equal(oversized.statusCode, 413);

  const undersized = createResponse();
  await handlers.initiate({ body: { contentType: "image/jpeg", byteLength: 11 } }, undersized);
  assert.equal(undersized.statusCode, 413);
});

test("conflicting retry data and cancellation return proper results", async () => {
  const uploadId = randomUUID();
  let cancelled = false;
  const handlers = createChunkedMediaUploadHandlers({
    async cleanupUploads() {},
    async initiateUpload() {},
    async storeChunk() { return { status: "conflict" }; },
    async completeUpload() { return { status: "incomplete" }; },
    async cancelUpload(id) { cancelled = id === uploadId; },
  });
  const conflict = createResponse();
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]);
  await handlers.chunk({
    body: {
      uploadId,
      chunkIndex: 0,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      data: bytes.toString("base64"),
    },
  }, conflict);
  assert.equal(conflict.statusCode, 409);

  const cancelledResponse = createResponse();
  await handlers.cancel({ params: { uploadId } }, cancelledResponse);
  assert.equal(cancelledResponse.statusCode, 200);
  assert.equal(cancelled, true);
});
