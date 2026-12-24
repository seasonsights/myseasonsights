import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  createMediaUploadHandler,
  MAX_MEDIA_UPLOAD_BYTES,
} from "./mediaUpload.js";
import { sendTiDBMedia } from "./mediaDelivery.js";

function createResponse() {
  return {
    statusCode: 200,
    headers: new Map(),
    body: undefined,
    chunks: [],
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(name, value) {
      this.headers.set(name.toLowerCase(), value);
      return this;
    },
    json(value) {
      this.body = value;
      return this;
    },
    end(value) {
      if (value) this.chunks.push(Buffer.from(value));
      this.body = Buffer.concat(this.chunks);
      return this;
    },
    write(value) {
      this.chunks.push(Buffer.from(value));
      return true;
    },
  };
}

function createJpeg() {
  return Buffer.from([0xff, 0xd8, 0xff, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
}

function createMp4() {
  const file = Buffer.alloc(16);
  file.write("ftyp", 4, "ascii");
  return file;
}

async function submitUpload(contentType, body, options = {}) {
  const response = createResponse();
  const handler = createMediaUploadHandler({
    storeMedia: options.storeMedia || (async () => {}),
    generateId: options.generateId || (() => "123e4567-e89b-42d3-a456-426614174000"),
    logError: options.logError || (() => {}),
  });
  await handler({ headers: { "content-type": contentType }, body }, response);
  return response;
}

test("uploads a valid JPG to TiDB and keeps the existing response shape", async () => {
  const file = createJpeg();
  let savedMedia;
  const response = await submitUpload("image/jpeg", file, {
    generateId: (() => {
      const ids = [
        "123e4567-e89b-42d3-a456-426614174000",
        "123e4567-e89b-42d3-a456-426614174001",
      ];
      return () => ids.shift();
    })(),
    storeMedia: async (media) => { savedMedia = media; },
  });

  assert.equal(response.statusCode, 201);
  assert.deepEqual(response.body, {
    url: "/uploads/123e4567-e89b-42d3-a456-426614174000.jpg",
    mimeType: "image/jpeg",
  });
  assert.equal(savedMedia.mediaId, "123e4567-e89b-42d3-a456-426614174001");
  assert.equal(savedMedia.urlKey, response.body.url.slice("/uploads/".length));
  assert.equal(savedMedia.fileName, savedMedia.urlKey);
  assert.equal(savedMedia.contentType, "image/jpeg");
  assert.equal(savedMedia.mediaType, "image");
  assert.equal(savedMedia.byteLength, file.length);
  assert.equal(savedMedia.sha256, createHash("sha256").update(file).digest("hex"));
  assert.deepEqual(savedMedia.fileData, file);
  assert.equal(Object.hasOwn(response.body, "fileData"), false);
});

test("uploads a valid MP4 as video media", async () => {
  const file = createMp4();
  let savedMedia;
  const response = await submitUpload("video/mp4", file, {
    storeMedia: async (media) => { savedMedia = media; },
  });

  assert.equal(response.statusCode, 201);
  assert.equal(response.body.mimeType, "video/mp4");
  assert.equal(response.body.url, "/uploads/123e4567-e89b-42d3-a456-426614174000.mp4");
  assert.equal(savedMedia.mediaType, "video");
  assert.deepEqual(savedMedia.fileData, file);
});

test("rejects unsupported MIME types without storing media", async () => {
  let stored = false;
  const response = await submitUpload("application/pdf", createJpeg(), {
    storeMedia: async () => { stored = true; },
  });

  assert.equal(response.statusCode, 400);
  assert.match(response.body.error, /valid JPEG, PNG, WebP, MP4 or WebM/);
  assert.equal(stored, false);
});

test("rejects invalid file signatures without storing media", async () => {
  let stored = false;
  const response = await submitUpload("image/jpeg", Buffer.from("not an image"), {
    storeMedia: async () => { stored = true; },
  });

  assert.equal(response.statusCode, 400);
  assert.equal(stored, false);
});

test("rejects files larger than 25 MB without storing media", async () => {
  let stored = false;
  const response = await submitUpload("image/jpeg", Buffer.alloc(MAX_MEDIA_UPLOAD_BYTES + 1), {
    storeMedia: async () => { stored = true; },
  });

  assert.equal(response.statusCode, 413);
  assert.match(response.body.error, /no larger than 25 MB/);
  assert.equal(stored, false);
});

test("returns a conflict when the generated URL key already exists", async () => {
  const duplicate = Object.assign(new Error("duplicate"), { code: "ER_DUP_ENTRY" });
  const response = await submitUpload("image/jpeg", createJpeg(), {
    storeMedia: async () => { throw duplicate; },
  });

  assert.equal(response.statusCode, 409);
  assert.match(response.body.error, /URL conflict/);
});

test("does not report success or fall back to disk when TiDB storage fails", async () => {
  let loggedCode;
  const unavailable = Object.assign(new Error("database unavailable"), { status: 503 });
  const response = await submitUpload("image/jpeg", createJpeg(), {
    storeMedia: async () => { throw unavailable; },
    logError: (_message, code) => { loggedCode = code; },
  });

  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.body, { error: "Media storage is temporarily unavailable." });
  assert.equal(loggedCode, 503);
});

test("serves TiDB video media with byte-range support", async () => {
  const response = createResponse();
  const file = Buffer.from("abcdefgh");
  await sendTiDBMedia(
    { method: "GET", headers: { range: "bytes=2-5" } },
    response,
    {
      mediaId: "media-id",
      urlKey: "123e4567-e89b-42d3-a456-426614174000.mp4",
      contentType: "video/mp4",
      byteLength: file.length,
    },
    async (_mediaId, offset, length) => file.subarray(offset, offset + length),
  );

  assert.equal(response.statusCode, 206);
  assert.equal(response.headers.get("content-range"), "bytes 2-5/8");
  assert.equal(response.headers.get("content-length"), "4");
  assert.equal(response.headers.get("accept-ranges"), "bytes");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(response.body, Buffer.from("cdef"));
});

test("rejects invalid byte ranges for TiDB media", async () => {
  const response = createResponse();
  await sendTiDBMedia(
    { method: "GET", headers: { range: "bytes=8-9" } },
    response,
    {
      mediaId: "media-id",
      urlKey: "123e4567-e89b-42d3-a456-426614174000.mp4",
      contentType: "video/mp4",
      byteLength: 8,
    },
    async () => Buffer.alloc(0),
  );

  assert.equal(response.statusCode, 416);
  assert.equal(response.headers.get("content-range"), "bytes */8");
});
