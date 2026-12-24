import { createHash, randomUUID } from "node:crypto";

export const MAX_MEDIA_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MEDIA_UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024;
export const MEDIA_UPLOAD_SESSION_HOURS = 24;

export const allowedChunkUploads = {
  "image/jpeg": { extension: "jpg", signature: (file) => file[0] === 0xff && file[1] === 0xd8 && file[2] === 0xff },
  "image/png": { extension: "png", signature: (file) => file.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) },
  "image/webp": { extension: "webp", signature: (file) => file.toString("ascii", 0, 4) === "RIFF" && file.toString("ascii", 8, 12) === "WEBP" },
  "video/mp4": { extension: "mp4", signature: (file) => file.toString("ascii", 4, 8) === "ftyp" },
  "video/webm": { extension: "webm", signature: (file) => file.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) },
};

export function isValidMediaSignature(mimeType, file) {
  const rule = allowedChunkUploads[mimeType];
  return Boolean(rule && file.length >= 12 && rule.signature(file));
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

export function createChunkedMediaUploadHandlers({
  initiateUpload,
  storeChunk,
  completeUpload,
  cancelUpload,
  cleanupUploads,
  generateId = randomUUID,
  logError = console.error,
}) {
  if (!initiateUpload || !storeChunk || !completeUpload || !cancelUpload || !cleanupUploads) {
    throw new TypeError("Chunked media upload repository functions are required.");
  }

  return {
    initiate: async (req, res) => {
      try {
        await cleanupUploads();
      } catch (error) {
        logError("Abandoned media upload cleanup failed:", error.code || "storage_error");
      }
      const mimeType = String(req.body?.contentType || "").split(";")[0].trim().toLowerCase();
      const byteLength = Number(req.body?.byteLength);
      if (!allowedChunkUploads[mimeType]) {
        return res.status(400).json({ error: "Choose a valid JPEG, PNG, WebP, MP4 or WebM file." });
      }
      if (!Number.isSafeInteger(byteLength) || byteLength < 12 || byteLength > MAX_MEDIA_UPLOAD_BYTES) {
        return res.status(413).json({ error: "Choose a media file no larger than 25 MB." });
      }
      const uploadId = generateId();
      const mediaId = generateId();
      const fileName = `${generateId()}.${allowedChunkUploads[mimeType].extension}`;
      const chunkCount = Math.ceil(byteLength / MEDIA_UPLOAD_CHUNK_BYTES);
      try {
        await initiateUpload({
          uploadId,
          mediaId,
          urlKey: fileName,
          fileName,
          contentType: mimeType,
          mediaType: mimeType.startsWith("image/") ? "image" : "video",
          byteLength,
          chunkSize: MEDIA_UPLOAD_CHUNK_BYTES,
          chunkCount,
          expiresAt: new Date(Date.now() + MEDIA_UPLOAD_SESSION_HOURS * 60 * 60 * 1000),
          expectedSha256: typeof req.body?.sha256 === "string" && /^[a-f0-9]{64}$/i.test(req.body.sha256)
            ? req.body.sha256.toLowerCase()
            : null,
        });
        return res.status(201).json({
          uploadId,
          chunkSize: MEDIA_UPLOAD_CHUNK_BYTES,
          chunkCount,
          url: `/uploads/${fileName}`,
          mimeType,
        });
      } catch (error) {
        if (error.code === "ER_DUP_ENTRY") {
          return res.status(409).json({ error: "A media upload conflict occurred. Please upload again." });
        }
        logError("Media upload session initialization failed:", error.code || "storage_error");
        return res.status(503).json({ error: "Media upload storage is temporarily unavailable." });
      }
    },

    chunk: async (req, res) => {
      const uploadId = typeof req.body?.uploadId === "string" ? req.body.uploadId : "";
      const chunkIndex = Number(req.body?.chunkIndex);
      const chunkSha256 = typeof req.body?.sha256 === "string" ? req.body.sha256.toLowerCase() : "";
      const encoded = typeof req.body?.data === "string" ? req.body.data : "";
      if (!/^[0-9a-f-]{36}$/i.test(uploadId)) {
        return res.status(400).json({ error: "Upload session is invalid." });
      }
      if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0) {
        return res.status(400).json({ error: "Chunk index is invalid." });
      }
      if (!/^[a-f0-9]{64}$/i.test(chunkSha256) || !encoded) {
        return res.status(400).json({ error: "Chunk data or checksum is invalid." });
      }
      let chunk;
      try {
        chunk = Buffer.from(encoded, "base64");
      } catch {
        return res.status(400).json({ error: "Chunk data is invalid." });
      }
      if (!chunk.length || chunk.length > MEDIA_UPLOAD_CHUNK_BYTES) {
        return res.status(413).json({ error: "Chunk size exceeds the upload limit." });
      }
      if (chunk.toString("base64").replace(/=+$/, "") !== encoded.replace(/=+$/, "")) {
        return res.status(400).json({ error: "Chunk data is invalid." });
      }
      if (sha256(chunk) !== chunkSha256) {
        return res.status(400).json({ error: "Chunk checksum mismatch." });
      }
      try {
        const result = await storeChunk({
          uploadId,
          chunkIndex,
          chunkSize: chunk.length,
          chunkSha256,
          chunkData: chunk,
        });
        if (result.status === "completed") {
          return res.status(200).json({ received: true, duplicate: true, uploadId });
        }
        if (result.status === "duplicate") {
          return res.status(200).json({ received: true, duplicate: true, uploadId });
        }
        if (result.status === "conflict") {
          return res.status(409).json({ error: "This chunk was uploaded with different data." });
        }
        if (result.status === "missing") {
          return res.status(404).json({ error: "Upload session was not found or expired." });
        }
        if (result.status === "invalid") {
          return res.status(400).json({ error: "Chunk index or upload session is invalid." });
        }
        return res.status(200).json({ received: true, duplicate: false, uploadId });
      } catch (error) {
        logError("Media chunk storage failed:", error.code || "storage_error");
        return res.status(503).json({ error: "Media chunk storage is temporarily unavailable." });
      }
    },

    complete: async (req, res) => {
      const uploadId = typeof req.body?.uploadId === "string" ? req.body.uploadId : "";
      const submittedSha256 = typeof req.body?.sha256 === "string" ? req.body.sha256.toLowerCase() : "";
      if (!/^[0-9a-f-]{36}$/i.test(uploadId)) {
        return res.status(400).json({ error: "Upload session is invalid." });
      }
      if (!/^[a-f0-9]{64}$/i.test(submittedSha256)) {
        return res.status(400).json({ error: "File checksum is invalid." });
      }
      try {
        const result = await completeUpload(uploadId, submittedSha256);
        if (result.status === "missing") {
          return res.status(404).json({ error: "Upload session was not found or expired." });
        }
        if (result.status === "incomplete") {
          return res.status(409).json({ error: "Not all upload chunks have been received." });
        }
        if (result.status === "checksum") {
          return res.status(400).json({ error: "The complete file checksum did not match." });
        }
        if (result.status === "signature") {
          return res.status(400).json({ error: "Choose a valid JPEG, PNG, WebP, MP4 or WebM file." });
        }
        if (result.status === "conflict") {
          return res.status(409).json({ error: "A media URL conflict occurred. Please upload again." });
        }
        return res.status(201).json(result.response);
      } catch (error) {
        logError("Media upload completion failed:", error.code || "storage_error");
        return res.status(503).json({ error: "Media upload could not be completed." });
      }
    },

    cancel: async (req, res) => {
      const uploadId = typeof req.params?.uploadId === "string" ? req.params.uploadId : "";
      if (!/^[0-9a-f-]{36}$/i.test(uploadId)) {
        return res.status(400).json({ error: "Upload session is invalid." });
      }
      try {
        await cancelUpload(uploadId);
        return res.status(200).json({ cancelled: true, uploadId });
      } catch (error) {
        logError("Media upload cancellation failed:", error.code || "storage_error");
        return res.status(503).json({ error: "Media upload could not be cancelled." });
      }
    },
  };
}
