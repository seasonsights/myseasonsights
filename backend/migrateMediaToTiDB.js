import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import {
  closeTiDB,
  countTiDBMediaByUrlKeys,
  getTiDBMediaChunkById,
  getTiDBMediaMetadataByUrlKey,
  initializeTiDB,
  listTiDBMediaReferenceSources,
  saveTiDBMedia,
} from "./tidbStore.js";
import {
  createReadOnlyMediaManifest,
  migrateMediaManifest,
} from "./mediaMigration.js";

const backendDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectDirectory = path.resolve(backendDirectory, "..");
const uploadDirectory = path.join(projectDirectory, "frontend", "public", "uploads");
const manifestPath = path.join(backendDirectory, "media-migration-manifest.json");
const expectedFileCount = 13;
const expectedTotalBytes = 3_562_216;
let connected = false;
let initializationAttempted = false;

try {
  loadEnv({ path: path.join(projectDirectory, ".env") });
  initializationAttempted = true;
  connected = await initializeTiDB();
  if (!connected) throw Object.assign(new Error(), { code: "TIDB_NOT_CONFIGURED" });

  const referenceSources = await listTiDBMediaReferenceSources();
  const manifest = await createReadOnlyMediaManifest({
    uploadDirectory,
    referenceSources,
    expectedFileCount,
  });
  if (manifest.totalByteLength !== expectedTotalBytes) {
    throw Object.assign(new Error(), { code: "MEDIA_TOTAL_BYTES_MISMATCH" });
  }

  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const migration = await migrateMediaManifest({
    manifest,
    uploadDirectory,
    repository: {
      getMetadataByUrlKey: getTiDBMediaMetadataByUrlKey,
      saveMedia: saveTiDBMedia,
      readChunk: getTiDBMediaChunkById,
    },
  });
  const storedCount = await countTiDBMediaByUrlKeys(manifest.files.map((file) => file.fileName));
  if (storedCount !== expectedFileCount) {
    throw Object.assign(new Error(), { code: "MIGRATED_COUNT_MISMATCH" });
  }

  const verifiedOriginals = await createReadOnlyMediaManifest({
    uploadDirectory,
    referenceSources,
    expectedFileCount,
  });
  const originalsIntact = manifest.files.every((file, index) => {
    const after = verifiedOriginals.files[index];
    return file.fileName === after.fileName &&
      file.byteLength === after.byteLength &&
      file.mimeType === after.mimeType &&
      file.sha256 === after.sha256;
  });
  if (!originalsIntact) throw Object.assign(new Error(), { code: "SOURCE_FILES_CHANGED" });

  console.log(JSON.stringify({
    manifestPath: path.relative(projectDirectory, manifestPath),
    fileCount: migration.fileCount,
    totalByteLength: manifest.totalByteLength,
    migratedCount: migration.migratedCount,
    skippedCount: migration.skippedCount,
    verifiedCount: migration.verifiedCount,
    storedCount,
    originalFilesIntact: originalsIntact,
    files: migration.files.map((file) => ({
      ...file,
      mimeType: manifest.files.find((item) => item.fileName === file.fileName).mimeType,
      references: manifest.files.find((item) => item.fileName === file.fileName).references,
    })),
  }, null, 2));
} catch (error) {
  process.exitCode = 1;
  console.error(JSON.stringify({
    status: "failed",
    code: error.code || "MEDIA_MIGRATION_FAILED",
    fileName: error.fileName || null,
    conflicts: error.conflicts || [],
    completed: error.completed || [],
    originalFilesRetained: true,
  }, null, 2));
} finally {
  if (initializationAttempted) await closeTiDB();
}
