import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const mimeByExtension = new Map([
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
  [".mp4", "video/mp4"],
  [".webm", "video/webm"],
]);
const signatureMatches = {
  "image/jpeg": (data) => data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff,
  "image/png": (data) => data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  "image/webp": (data) => data.length >= 12 && data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP",
  "video/mp4": (data) => data.length >= 12 && data.toString("ascii", 4, 8) === "ftyp",
  "video/webm": (data) => data.length >= 4 && data.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])),
};

function createMigrationError(code, fileName, message) {
  const error = new Error(message);
  error.code = code;
  error.fileName = fileName;
  return error;
}

function detectMediaType(fileName, data) {
  const mimeType = mimeByExtension.get(path.extname(fileName).toLowerCase());
  if (!mimeType || !signatureMatches[mimeType](data)) {
    throw createMigrationError("UNSUPPORTED_MEDIA_FILE", fileName, "File extension and media signature do not match.");
  }
  return mimeType;
}

function findReferences(value, fileNames, source, fieldPath = "$", references = []) {
  if (typeof value === "string") {
    for (const fileName of fileNames) {
      if (value.includes(fileName)) references.push({ fileName, source, fieldPath });
    }
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => findReferences(item, fileNames, source, `${fieldPath}[${index}]`, references));
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      findReferences(item, fileNames, source, `${fieldPath}.${key}`, references);
    }
  }
  return references;
}

export function collectMediaReferences(sources, fileNames) {
  const references = new Map(fileNames.map((fileName) => [fileName, []]));
  for (const item of sources) {
    const matches = findReferences(item.value, fileNames, item.source);
    for (const match of matches) references.get(match.fileName)?.push({
      source: match.source,
      fieldPath: match.fieldPath,
    });
  }
  return references;
}

export async function createReadOnlyMediaManifest({
  uploadDirectory,
  referenceSources = [],
  expectedFileCount = 13,
}) {
  const entries = (await readdir(uploadDirectory, { withFileTypes: true }))
    .sort((left, right) => left.name.localeCompare(right.name));
  if (entries.length !== expectedFileCount || entries.some((entry) => !entry.isFile())) {
    throw createMigrationError(
      "MEDIA_FILE_COUNT_MISMATCH",
      "",
      `Expected ${expectedFileCount} upload files but found ${entries.length}.`,
    );
  }

  const fileRecords = [];
  for (const entry of entries) {
    const fileData = await readFile(path.join(uploadDirectory, entry.name));
    const mimeType = detectMediaType(entry.name, fileData);
    fileRecords.push({
      fileName: entry.name,
      byteLength: fileData.length,
      mimeType,
      sha256: createHash("sha256").update(fileData).digest("hex"),
    });
  }

  const refs = collectMediaReferences(referenceSources, fileRecords.map((file) => file.fileName));
  const files = fileRecords.map((file) => ({
    ...file,
    references: refs.get(file.fileName),
  }));
  return {
    sourceDirectory: "frontend/public/uploads",
    fileCount: files.length,
    totalByteLength: files.reduce((total, file) => total + file.byteLength, 0),
    files,
  };
}

function isMatchingMetadata(metadata, file) {
  const mediaType = file.mimeType.startsWith("image/") ? "image" : "video";
  return metadata &&
    metadata.urlKey === file.fileName &&
    metadata.fileName === file.fileName &&
    metadata.contentType === file.mimeType &&
    metadata.mediaType === mediaType &&
    metadata.sha256 === file.sha256 &&
    Number(metadata.byteLength) === file.byteLength;
}

async function verifyStoredMedia(file, fileData, mediaId, readChunk, chunkSize) {
  const checksum = createHash("sha256");
  for (let offset = 0; offset < file.byteLength;) {
    const requestedLength = Math.min(chunkSize, file.byteLength - offset);
    const chunk = await readChunk(mediaId, offset, requestedLength);
    if (!Buffer.isBuffer(chunk) || chunk.length !== requestedLength ||
        !chunk.equals(fileData.subarray(offset, offset + requestedLength))) {
      throw createMigrationError("MEDIA_BINARY_MISMATCH", file.fileName, "Stored media bytes differ from the original.");
    }
    checksum.update(chunk);
    offset += chunk.length;
  }
  if (checksum.digest("hex") !== file.sha256) {
    throw createMigrationError("MEDIA_CHECKSUM_MISMATCH", file.fileName, "Stored media checksum differs from the original.");
  }
}

export async function migrateMediaManifest({
  manifest,
  uploadDirectory,
  repository,
  generateId = randomUUID,
  chunkSize = 256 * 1024,
}) {
  if (!manifest || !Array.isArray(manifest.files) ||
      typeof repository?.getMetadataByUrlKey !== "function" ||
      typeof repository?.saveMedia !== "function" ||
      typeof repository?.readChunk !== "function" ||
      !Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
    throw new TypeError("Media migration inputs are invalid.");
  }

  const sourceData = new Map();
  for (const file of manifest.files) {
    const data = await readFile(path.join(uploadDirectory, file.fileName));
    const actualHash = createHash("sha256").update(data).digest("hex");
    if (data.length !== file.byteLength || actualHash !== file.sha256 ||
        detectMediaType(file.fileName, data) !== file.mimeType) {
      throw createMigrationError("MEDIA_SOURCE_CHANGED", file.fileName, "Source file no longer matches the manifest.");
    }
    sourceData.set(file.fileName, data);
  }

  const existingByName = new Map();
  const conflicts = [];
  for (const file of manifest.files) {
    const existing = await repository.getMetadataByUrlKey(file.fileName);
    if (existing && !isMatchingMetadata(existing, file)) conflicts.push(file.fileName);
    existingByName.set(file.fileName, existing);
  }
  if (conflicts.length) {
    const error = createMigrationError(
      "MEDIA_URL_CONFLICT",
      conflicts[0],
      `Existing media URL key checksum or byte length conflicts: ${conflicts.join(", ")}`,
    );
    error.conflicts = conflicts;
    throw error;
  }

  for (const file of manifest.files) {
    const existing = existingByName.get(file.fileName);
    if (!existing) continue;
    if (!existing.mediaId) {
      throw createMigrationError("MEDIA_METADATA_INVALID", file.fileName, "Existing media metadata is missing its ID.");
    }
    await verifyStoredMedia(
      file,
      sourceData.get(file.fileName),
      existing.mediaId,
      repository.readChunk,
      chunkSize,
    );
  }

  const results = [];
  try {
    for (const file of manifest.files) {
      const fileData = sourceData.get(file.fileName);
      let existing = existingByName.get(file.fileName);
      let status = "skipped";
      let needsVerification = !existing;
      if (!existing) {
        const media = {
          mediaId: generateId(),
          urlKey: file.fileName,
          fileName: file.fileName,
          contentType: file.mimeType,
          mediaType: file.mimeType.startsWith("image/") ? "image" : "video",
          byteLength: file.byteLength,
          sha256: file.sha256,
          fileData,
        };
        try {
          await repository.saveMedia(media);
          existing = await repository.getMetadataByUrlKey(file.fileName);
          if (!isMatchingMetadata(existing, file) || existing.mediaId !== media.mediaId) {
            throw createMigrationError(
              "MEDIA_METADATA_MISMATCH",
              file.fileName,
              "Stored media metadata differs from the original manifest.",
            );
          }
          status = "migrated";
        } catch (error) {
          if (error.code !== "ER_DUP_ENTRY") throw error;
          existing = await repository.getMetadataByUrlKey(file.fileName);
          if (!isMatchingMetadata(existing, file)) {
            throw createMigrationError(
              "MEDIA_URL_CONFLICT",
              file.fileName,
              "A concurrent URL key conflict has a different checksum or byte length.",
            );
          }
          needsVerification = true;
        }
      }

      if (!existing?.mediaId) {
        throw createMigrationError("MEDIA_METADATA_INVALID", file.fileName, "Media metadata is missing its ID.");
      }
      if (needsVerification) {
        await verifyStoredMedia(file, fileData, existing.mediaId, repository.readChunk, chunkSize);
      }
      results.push({
        fileName: file.fileName,
        byteLength: file.byteLength,
        sha256: file.sha256,
        status,
      });
    }
  } catch (error) {
    error.completed = results;
    throw error;
  }

  return {
    fileCount: manifest.files.length,
    migratedCount: results.filter((file) => file.status === "migrated").length,
    skippedCount: results.filter((file) => file.status === "skipped").length,
    verifiedCount: results.length,
    files: results,
  };
}
