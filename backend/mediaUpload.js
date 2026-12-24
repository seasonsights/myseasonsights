import { createHash, randomUUID } from "node:crypto";

export const MAX_MEDIA_UPLOAD_BYTES = 25 * 1024 * 1024;

const allowedUploads = {
  "image/jpeg": { extension: "jpg", signature: (file) => file[0] === 0xff && file[1] === 0xd8 && file[2] === 0xff },
  "image/png": { extension: "png", signature: (file) => file.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) },
  "image/webp": { extension: "webp", signature: (file) => file.toString("ascii", 0, 4) === "RIFF" && file.toString("ascii", 8, 12) === "WEBP" },
  "video/mp4": { extension: "mp4", signature: (file) => file.toString("ascii", 4, 8) === "ftyp" },
  "video/webm": { extension: "webm", signature: (file) => file.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) },
};

function isValidUpload(mimeType, file) {
  const rule = allowedUploads[mimeType];
  return Boolean(rule && file.length >= 12 && rule.signature(file));
}

export function createMediaUploadHandler({
  storeMedia,
  generateId = randomUUID,
  logError = console.error,
}) {
  if (typeof storeMedia !== "function") {
    throw new TypeError("A media storage function is required.");
  }

  return async (req, res) => {
    const mimeType = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    const file = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (file.length > MAX_MEDIA_UPLOAD_BYTES) {
      return res.status(413).json({ error: "Choose a media file no larger than 25 MB." });
    }
    if (!isValidUpload(mimeType, file)) {
      return res.status(400).json({
        error: "Choose a valid JPEG, PNG, WebP, MP4 or WebM file.",
      });
    }

    const { extension } = allowedUploads[mimeType];
    const fileName = `${generateId()}.${extension}`;
    const media = {
      mediaId: generateId(),
      urlKey: fileName,
      fileName,
      contentType: mimeType,
      mediaType: mimeType.startsWith("image/") ? "image" : "video",
      byteLength: file.length,
      sha256: createHash("sha256").update(file).digest("hex"),
      fileData: file,
    };

    try {
      await storeMedia(media);
    } catch (error) {
      if (error.code === "ER_DUP_ENTRY") {
        return res.status(409).json({ error: "A media URL conflict occurred. Please upload again." });
      }
      logError("TiDB media upload failed:", error.code || error.status || "storage_error");
      return res.status(503).json({ error: "Media storage is temporarily unavailable." });
    }

    return res.status(201).json({ url: `/uploads/${fileName}`, mimeType });
  };
}
