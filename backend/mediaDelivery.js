const uuidFilename = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.(?:jpg|png|webp|mp4|webm)$/i;
const safeFilename = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/;
export const MEDIA_DELIVERY_CHUNK_BYTES = 256 * 1024;
const allowedContentTypes = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "video/mp4",
  "video/webm",
]);

export function isSafeMediaFilename(filename) {
  return typeof filename === "string" &&
    filename !== "." &&
    filename !== ".." &&
    safeFilename.test(filename);
}

export function isImmutableMediaFilename(filename) {
  return typeof filename === "string" && uuidFilename.test(filename);
}

export function parseMediaRange(rangeHeader, totalBytes) {
  if (!rangeHeader) return { start: 0, end: totalBytes - 1, partial: false };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
  if (!match || (!match[1] && !match[2]) || totalBytes <= 0) return null;

  let start;
  let end;
  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;
    start = Math.max(totalBytes - suffixLength, 0);
    end = totalBytes - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : totalBytes - 1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || start >= totalBytes || end < start) {
    return null;
  }
  return { start, end: Math.min(end, totalBytes - 1), partial: true };
}

function waitForDrain(response) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      response.removeListener("drain", onDrain);
      response.removeListener("close", onClose);
      response.removeListener("error", onError);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      resolve();
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    response.once("drain", onDrain);
    response.once("close", onClose);
    response.once("error", onError);
  });
}

export async function sendTiDBMedia(req, res, media, readChunk, chunkSize = MEDIA_DELIVERY_CHUNK_BYTES) {
  const totalBytes = Number(media.byteLength);
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 ||
      !allowedContentTypes.has(media.contentType) ||
      typeof media.mediaId !== "string" ||
      typeof readChunk !== "function" ||
      !Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
    throw new TypeError("TiDB media metadata is invalid.");
  }

  const range = parseMediaRange(req.headers.range, totalBytes);
  res.setHeader("Content-Type", media.contentType);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", isImmutableMediaFilename(media.urlKey)
    ? "public, max-age=31536000, immutable"
    : "public, max-age=300");

  if (!range) {
    res.status(416);
    res.setHeader("Content-Range", `bytes */${totalBytes}`);
    res.setHeader("Content-Length", "0");
    return res.end();
  }

  const responseLength = range.end - range.start + 1;
  res.setHeader("Content-Length", String(responseLength));
  if (range.partial) {
    res.status(206);
    res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${totalBytes}`);
  }
  if (req.method === "HEAD" || responseLength === 0) return res.end();

  for (let offset = range.start; offset <= range.end;) {
    if (req.aborted || res.destroyed) return;
    const requestedLength = Math.min(chunkSize, range.end - offset + 1);
    const chunk = await readChunk(media.mediaId, offset, requestedLength);
    if (!Buffer.isBuffer(chunk) || chunk.length !== requestedLength) {
      throw new Error("TiDB returned an incomplete media chunk.");
    }
    offset += chunk.length;
    if (!res.write(chunk)) await waitForDrain(res);
  }
  return res.end();
}

export function createPublicMediaHandler({
  getMediaMetadata,
  readMediaChunk,
  isStorageConfigured = () => true,
  logError = console.error,
}) {
  if (typeof getMediaMetadata !== "function" || typeof readMediaChunk !== "function") {
    throw new TypeError("TiDB media repository functions are required.");
  }

  return async (req, res, next) => {
    const { filename } = req.params;
    if (!isSafeMediaFilename(filename)) {
      return res.status(400).json({ error: "Invalid media filename." });
    }
    if (!isStorageConfigured()) return next();

    let media;
    try {
      media = await getMediaMetadata(filename);
    } catch (error) {
      logError("TiDB media read failed:", error.code || "storage_error");
      return res.status(503).json({ error: "Media storage is temporarily unavailable." });
    }
    if (!media) return next();

    try {
      return await sendTiDBMedia(req, res, { ...media, urlKey: filename }, readMediaChunk);
    } catch (error) {
      logError("TiDB media delivery failed:", error.code || "storage_error");
      if (res.headersSent) return res.destroy();
      return res.status(503).json({ error: "Media storage is temporarily unavailable." });
    }
  };
}
