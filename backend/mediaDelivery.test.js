import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createPublicMediaHandler,
  isImmutableMediaFilename,
  isSafeMediaFilename,
  parseMediaRange,
  sendTiDBMedia,
} from "./mediaDelivery.js";

const filename = "123e4567-e89b-42d3-a456-426614174000.mp4";
const media = {
  mediaId: "123e4567-e89b-42d3-a456-426614174001",
  urlKey: filename,
  contentType: "video/mp4",
  byteLength: 10,
  sha256: "a".repeat(64),
};

function createResponse() {
  return {
    statusCode: 200,
    headers: new Map(),
    chunks: [],
    body: undefined,
    headersSent: false,
    destroyed: false,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(name, value) {
      this.headers.set(name.toLowerCase(), value);
      return this;
    },
    write(chunk) {
      this.headersSent = true;
      this.chunks.push(Buffer.from(chunk));
      return true;
    },
    end(chunk) {
      if (chunk) this.chunks.push(Buffer.from(chunk));
      this.body = Buffer.concat(this.chunks);
      return this;
    },
    json(value) {
      this.body = value;
      return this;
    },
    destroy() {
      this.destroyed = true;
    },
  };
}

test("parses bounded, suffix, and unsatisfiable byte ranges", () => {
  assert.deepEqual(parseMediaRange(undefined, 10), { start: 0, end: 9, partial: false });
  assert.deepEqual(parseMediaRange("bytes=2-5", 10), { start: 2, end: 5, partial: true });
  assert.deepEqual(parseMediaRange("bytes=-3", 10), { start: 7, end: 9, partial: true });
  assert.equal(parseMediaRange("bytes=10-", 10), null);
  assert.equal(parseMediaRange("bytes=0-1,4-5", 10), null);
});

test("validates URL filenames and immutable cache eligibility", () => {
  assert.equal(isSafeMediaFilename(filename), true);
  assert.equal(isSafeMediaFilename(".."), false);
  assert.equal(isSafeMediaFilename("../secret.jpg"), false);
  assert.equal(isSafeMediaFilename("folder\\secret.jpg"), false);
  assert.equal(isImmutableMediaFilename(filename), true);
  assert.equal(isImmutableMediaFilename("old-media.jpg"), false);
});

test("streams public TiDB media in bounded chunks with correct full response headers", async () => {
  const file = Buffer.from("0123456789");
  const response = createResponse();
  const reads = [];
  await sendTiDBMedia(
    { method: "GET", headers: {} },
    response,
    media,
    async (mediaId, offset, length) => {
      reads.push({ mediaId, offset, length });
      return file.subarray(offset, offset + length);
    },
    4,
  );

  assert.equal(response.statusCode, 200);
  assert.equal(response.headers.get("content-type"), "video/mp4");
  assert.equal(response.headers.get("content-length"), "10");
  assert.equal(response.headers.get("accept-ranges"), "bytes");
  assert.equal(response.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.deepEqual(response.body, file);
  assert.deepEqual(reads.map(({ offset, length }) => [offset, length]), [[0, 4], [4, 4], [8, 2]]);
});

test("streams only the requested MP4 range and returns 206 headers", async () => {
  const file = Buffer.from("0123456789");
  const response = createResponse();
  const reads = [];
  await sendTiDBMedia(
    { method: "GET", headers: { range: "bytes=3-7" } },
    response,
    media,
    async (_mediaId, offset, length) => {
      reads.push([offset, length]);
      return file.subarray(offset, offset + length);
    },
    2,
  );

  assert.equal(response.statusCode, 206);
  assert.equal(response.headers.get("content-range"), "bytes 3-7/10");
  assert.equal(response.headers.get("content-length"), "5");
  assert.deepEqual(response.body, Buffer.from("34567"));
  assert.deepEqual(reads, [[3, 2], [5, 2], [7, 1]]);
});

test("HEAD returns metadata headers without reading the BLOB", async () => {
  const response = createResponse();
  let reads = 0;
  await sendTiDBMedia(
    { method: "HEAD", headers: { range: "bytes=0-3" } },
    response,
    media,
    async () => { reads += 1; return Buffer.alloc(4); },
  );

  assert.equal(response.statusCode, 206);
  assert.equal(response.headers.get("content-range"), "bytes 0-3/10");
  assert.equal(response.headers.get("content-length"), "4");
  assert.equal(reads, 0);
  assert.deepEqual(response.body, Buffer.alloc(0));
});

test("invalid ranges return 416 without reading media data", async () => {
  const response = createResponse();
  let reads = 0;
  await sendTiDBMedia(
    { method: "GET", headers: { range: "bytes=100-200" } },
    response,
    media,
    async () => { reads += 1; return Buffer.alloc(0); },
  );
  assert.equal(response.statusCode, 416);
  assert.equal(response.headers.get("content-range"), "bytes */10");
  assert.equal(response.headers.get("content-length"), "0");
  assert.equal(reads, 0);
});

test("public route looks in TiDB before delegating to filesystem fallback", async () => {
  const response = createResponse();
  const calls = [];
  const handler = createPublicMediaHandler({
    getMediaMetadata: async (urlKey) => {
      calls.push(["metadata", urlKey]);
      return media;
    },
    readMediaChunk: async (_mediaId, offset, length) => {
      calls.push(["chunk", offset, length]);
      return Buffer.from("0123456789").subarray(offset, offset + length);
    },
  });

  await handler({ method: "GET", params: { filename }, headers: {} }, response, () => {
    calls.push(["filesystem"]);
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, Buffer.from("0123456789"));
  assert.equal(calls[0][0], "metadata");
  assert.equal(calls.some(([kind]) => kind === "filesystem"), false);
});

test("public route delegates missing TiDB media to the filesystem fallback", async () => {
  const response = createResponse();
  let fallbackCalled = false;
  const handler = createPublicMediaHandler({
    getMediaMetadata: async () => null,
    readMediaChunk: async () => Buffer.alloc(0),
  });
  await handler(
    { method: "GET", params: { filename: "legacy-image.jpg" }, headers: {} },
    response,
    () => { fallbackCalled = true; },
  );
  assert.equal(fallbackCalled, true);
});

test("public route rejects traversal names and never queries TiDB", async () => {
  const response = createResponse();
  let queried = false;
  const handler = createPublicMediaHandler({
    getMediaMetadata: async () => { queried = true; return null; },
    readMediaChunk: async () => Buffer.alloc(0),
  });
  await handler({ method: "GET", params: { filename: ".." }, headers: {} }, response, () => {});
  assert.equal(response.statusCode, 400);
  assert.equal(queried, false);
});

test("public media does not require an Admin session", async () => {
  const response = createResponse();
  const handler = createPublicMediaHandler({
    getMediaMetadata: async () => media,
    readMediaChunk: async (_mediaId, offset, length) => Buffer.from("0123456789").subarray(offset, offset + length),
  });
  await handler({ method: "GET", params: { filename }, headers: {} }, response, () => {});
  assert.equal(response.statusCode, 200);
});

test("does not fall back to disk when TiDB metadata lookup fails", async () => {
  const response = createResponse();
  let fallbackCalled = false;
  const handler = createPublicMediaHandler({
    getMediaMetadata: async () => { throw Object.assign(new Error("db failure"), { code: "ETIMEDOUT" }); },
    readMediaChunk: async () => Buffer.alloc(0),
    logError: () => {},
  });
  await handler({ method: "GET", params: { filename }, headers: {} }, response, () => { fallbackCalled = true; });
  assert.equal(response.statusCode, 503);
  assert.equal(fallbackCalled, false);
});
