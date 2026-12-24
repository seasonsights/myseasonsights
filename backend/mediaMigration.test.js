import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  collectMediaReferences,
  createReadOnlyMediaManifest,
  migrateMediaManifest,
} from "./mediaMigration.js";

const temporaryDirectories = [];

async function createFixtureDirectory() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "seasonsights-media-migration-"));
  temporaryDirectories.push(directory);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
  const mp4 = Buffer.alloc(16);
  mp4.write("ftyp", 4, "ascii");
  await writeFile(path.join(directory, "a.jpg"), jpeg);
  await writeFile(path.join(directory, "b.mp4"), mp4);
  return { directory, jpeg, mp4 };
}

function createMemoryRepository({ failFileName } = {}) {
  const assets = new Map();
  const saves = [];
  return {
    assets,
    saves,
    async getMetadataByUrlKey(urlKey) {
      const asset = assets.get(urlKey);
      return asset
        ? {
          mediaId: asset.mediaId,
          urlKey: asset.urlKey,
          fileName: asset.fileName,
          contentType: asset.contentType,
          mediaType: asset.mediaType,
          byteLength: asset.fileData.length,
          sha256: asset.sha256,
        }
        : null;
    },
    async saveMedia(media) {
      saves.push(media);
      if (media.fileName === failFileName) throw Object.assign(new Error(), { code: "ER_DATA_TOO_LONG" });
      if (assets.has(media.urlKey)) throw Object.assign(new Error(), { code: "ER_DUP_ENTRY" });
      assets.set(media.urlKey, { ...media });
    },
    async readChunk(mediaId, offset, length) {
      const asset = [...assets.values()].find((item) => item.mediaId === mediaId);
      return asset ? asset.fileData.subarray(offset, offset + length) : null;
    },
  };
}

after(async () => {
  await Promise.all(temporaryDirectories.map((directory) => rm(directory, { recursive: true, force: true })));
});

test("generates a read-only manifest with detected MIME, size, SHA-256, and references", async () => {
  const { directory, jpeg, mp4 } = await createFixtureDirectory();
  const manifest = await createReadOnlyMediaManifest({
    uploadDirectory: directory,
    expectedFileCount: 2,
    referenceSources: [{
      source: "destinations:sample",
      value: { image: "/uploads/a.jpg", gallery: ["/uploads/b.mp4"] },
    }],
  });

  assert.equal(manifest.fileCount, 2);
  assert.equal(manifest.totalByteLength, jpeg.length + mp4.length);
  assert.deepEqual(manifest.files.map(({ fileName, mimeType }) => [fileName, mimeType]), [
    ["a.jpg", "image/jpeg"],
    ["b.mp4", "video/mp4"],
  ]);
  assert.equal(manifest.files[0].sha256, createHash("sha256").update(jpeg).digest("hex"));
  assert.deepEqual(manifest.files[0].references, [{
    source: "destinations:sample",
    fieldPath: "$.image",
  }]);
  assert.equal(manifest.files[1].references[0].fieldPath, "$.gallery[0]");
  assert.deepEqual(await readFile(path.join(directory, "a.jpg")), jpeg);
});

test("collects each matching content field without changing content values", () => {
  const references = collectMediaReferences([
    { source: "hero_slides:home:slide-1", value: { src: "/uploads/hero.jpg" } },
    { source: "packages:domestic", value: { image: "https://cdn.example/other.jpg" } },
  ], ["hero.jpg", "other.jpg"]);
  assert.deepEqual(references.get("hero.jpg"), [{
    source: "hero_slides:home:slide-1",
    fieldPath: "$.src",
  }]);
  assert.deepEqual(references.get("other.jpg"), [{
    source: "packages:domestic",
    fieldPath: "$.image",
  }]);
});

test("migrates assets atomically through the repository and is idempotent", async () => {
  const { directory } = await createFixtureDirectory();
  const manifest = await createReadOnlyMediaManifest({ uploadDirectory: directory, expectedFileCount: 2 });
  const repository = createMemoryRepository();
  const idValues = [
    "123e4567-e89b-42d3-a456-426614174000",
    "123e4567-e89b-42d3-a456-426614174001",
  ];
  const generateId = () => idValues.shift();

  const first = await migrateMediaManifest({
    manifest,
    uploadDirectory: directory,
    repository,
    generateId,
    chunkSize: 5,
  });
  const second = await migrateMediaManifest({
    manifest,
    uploadDirectory: directory,
    repository,
    generateId,
    chunkSize: 5,
  });

  assert.equal(first.migratedCount, 2);
  assert.equal(first.skippedCount, 0);
  assert.equal(first.verifiedCount, 2);
  assert.equal(second.migratedCount, 0);
  assert.equal(second.skippedCount, 2);
  assert.equal(repository.saves.length, 2);
  assert.deepEqual([...repository.assets.keys()], ["a.jpg", "b.mp4"]);
});

test("stops before writing if an existing URL key has a different checksum", async () => {
  const { directory } = await createFixtureDirectory();
  const manifest = await createReadOnlyMediaManifest({ uploadDirectory: directory, expectedFileCount: 2 });
  const repository = createMemoryRepository();
  repository.assets.set("a.jpg", {
    mediaId: "existing-id",
    urlKey: "a.jpg",
    fileName: "a.jpg",
    contentType: "image/jpeg",
    mediaType: "image",
    fileData: Buffer.from("different"),
    sha256: "f".repeat(64),
  });

  await assert.rejects(
    migrateMediaManifest({ manifest, uploadDirectory: directory, repository }),
    (error) => error.code === "MEDIA_URL_CONFLICT" && error.conflicts.includes("a.jpg"),
  );
  assert.equal(repository.saves.length, 0);
  assert.deepEqual(await readFile(path.join(directory, "a.jpg")), Buffer.from([0xff, 0xd8, 0xff, 0, 1, 2, 3, 4, 5, 6, 7, 8]));
});

test("verifies all matching existing BLOBs before inserting any missing media", async () => {
  const { directory, mp4 } = await createFixtureDirectory();
  const manifest = await createReadOnlyMediaManifest({ uploadDirectory: directory, expectedFileCount: 2 });
  const repository = createMemoryRepository();
  repository.assets.set("b.mp4", {
    mediaId: "existing-id",
    urlKey: "b.mp4",
    fileName: "b.mp4",
    contentType: "video/mp4",
    mediaType: "video",
    fileData: Buffer.alloc(mp4.length, 1),
    sha256: manifest.files[1].sha256,
  });

  await assert.rejects(
    migrateMediaManifest({ manifest, uploadDirectory: directory, repository }),
    (error) => error.code === "MEDIA_BINARY_MISMATCH" && error.fileName === "b.mp4",
  );
  assert.equal(repository.saves.length, 0);
});

test("reports partial migration failures while retaining every original file", async () => {
  const { directory, jpeg, mp4 } = await createFixtureDirectory();
  const manifest = await createReadOnlyMediaManifest({ uploadDirectory: directory, expectedFileCount: 2 });
  const repository = createMemoryRepository({ failFileName: "b.mp4" });
  const idValues = [
    "123e4567-e89b-42d3-a456-426614174000",
    "123e4567-e89b-42d3-a456-426614174001",
  ];

  let migrationError;
  try {
    await migrateMediaManifest({
      manifest,
      uploadDirectory: directory,
      repository,
      generateId: () => idValues.shift(),
    });
  } catch (error) {
    migrationError = error;
  }
  assert.equal(migrationError.code, "ER_DATA_TOO_LONG");
  assert.deepEqual(migrationError.completed.map((file) => file.fileName), ["a.jpg"]);
  assert.deepEqual(await readFile(path.join(directory, "a.jpg")), jpeg);
  assert.deepEqual(await readFile(path.join(directory, "b.mp4")), mp4);
});
