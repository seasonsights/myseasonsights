import assert from "node:assert/strict";
import { test } from "node:test";
import { persistTiDBRelationalContent } from "./tidbStore.js";
import { normalizeHeroVideoSlide } from "../shared/heroVideo.js";

function createRecordingPool(existingRows = {}) {
  const statements = [];
  const connection = {
    async beginTransaction() {
      statements.push({ kind: "begin" });
    },
    async execute(sql, parameters = []) {
      statements.push({ kind: "execute", sql, parameters });
      const selectMatch = sql.match(/^SELECT id, record_json, created_at, created_by, updated_at, updated_by FROM (destinations|pilgrimages)$/);
      if (selectMatch) return [structuredClone(existingRows[selectMatch[1]] || []), []];
      return [{ affectedRows: 1 }, []];
    },
    async query(sql, parameters = []) {
      statements.push({ kind: "query", sql, parameters });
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

test("saves content using bounded batched writes inside one transaction", async () => {
  const { pool, statements } = createRecordingPool();
  const destinations = Array.from({ length: 120 }, (_, index) => ({
    id: `place-${index}`,
    name: `Place ${index}`,
    state: "Rajasthan",
    region: "North India",
    price: "1000",
    groupPrices: { "1": "1000" },
    image: `/uploads/place-${index}.jpg`,
    gallery: [`/uploads/place-${index}-gallery.jpg`],
  }));
  const content = {
    destinations,
    pilgrimages: [],
    packages: [],
    regions: [],
    seasons: [],
    siteContent: {
      home: {
        hero: { id: "home-hero", src: "/uploads/home.jpg", mediaType: "image" },
        slides: [{ id: "home-slide", src: "/uploads/slide.jpg", mediaType: "image" }],
      },
    },
  };

  await persistTiDBRelationalContent(pool, content);

  const insertsByTable = (table) => statements.filter(({ kind, sql }) =>
    kind === "execute" && sql.startsWith(`INSERT INTO ${table} `));
  assert.equal(insertsByTable("destinations").length, 3);
  assert.equal(insertsByTable("trip_prices").length, 5);
  assert.equal(insertsByTable("trip_media").length, 5);
  assert.equal(insertsByTable("site_content").length, 1);
  assert.equal(insertsByTable("hero_slides").length, 1);
  assert.ok(statements.length < 30, `Expected bounded database round trips; received ${statements.length}.`);
  assert.ok(statements.some(({ kind }) => kind === "commit"));
  assert.ok(!statements.some(({ kind }) => kind === "rollback"));
  assert.ok(statements.some(({ kind }) => kind === "release"));
});

test("persists normalized hero video source and embed metadata in slide JSON", async () => {
  const { pool, statements } = createRecordingPool();
  const slide = normalizeHeroVideoSlide({
    id: "home-video",
    src: "https://youtu.be/dQw4w9WgXcQ",
    mediaType: "video",
    videoLoop: true,
  });

  await persistTiDBRelationalContent(pool, {
    destinations: [],
    pilgrimages: [],
    packages: [],
    regions: [],
    seasons: [],
    siteContent: { home: { slides: [slide] } },
  });

  const insert = statements.find(({ kind, sql }) =>
    kind === "execute" && sql.startsWith("INSERT INTO hero_slides "));
  const [pageKey, slideId, position, mediaType, mediaUrl, slideJson] = insert.parameters;
  assert.equal(pageKey, "home");
  assert.equal(slideId, "home-video");
  assert.equal(position, 0);
  assert.equal(mediaType, "video");
  assert.equal(mediaUrl, "https://youtu.be/dQw4w9WgXcQ");
  assert.deepEqual(JSON.parse(slideJson), slide);
});

test("preserves trip creation metadata and updates modification metadata only for changed records", async () => {
  const createdAt = new Date("2024-01-02T03:04:05.000Z");
  const updatedAt = new Date("2024-02-03T04:05:06.000Z");
  const unchangedDestination = { id: "keep-id", name: "Keep" };
  const changedDestination = { id: "edit-id", name: "Edited" };
  const existingRows = {
    destinations: [
      {
        id: "keep-id",
        record_json: JSON.stringify(unchangedDestination),
        created_at: createdAt,
        created_by: "First Admin",
        updated_at: updatedAt,
        updated_by: "Previous Editor",
      },
      {
        id: "edit-id",
        record_json: JSON.stringify({ id: "edit-id", name: "Before" }),
        created_at: createdAt,
        created_by: "First Admin",
        updated_at: updatedAt,
        updated_by: "Previous Editor",
      },
    ],
  };
  const { pool, statements } = createRecordingPool(existingRows);
  const content = {
    destinations: [
      unchangedDestination,
      changedDestination,
      { id: "new-id", name: "New" },
    ],
    pilgrimages: [{ id: "new-pilgrimage", name: "Pilgrimage" }],
    packages: [],
    regions: [],
    seasons: [],
    siteContent: {},
  };

  await persistTiDBRelationalContent(pool, content, "Current Admin");

  const rowsFromInsert = (table, width) => {
    const insert = statements.find(({ kind, sql }) =>
      kind === "execute" && sql.startsWith(`INSERT INTO ${table} `));
    return Array.from({ length: insert.parameters.length / width }, (_, index) =>
      insert.parameters.slice(index * width, (index + 1) * width));
  };
  const destinationRows = new Map(rowsFromInsert("destinations", 9).map((row) => [row[0], row]));
  const unchanged = destinationRows.get("keep-id");
  assert.equal(unchanged[5].toISOString(), createdAt.toISOString());
  assert.equal(unchanged[6], "First Admin");
  assert.equal(unchanged[7].toISOString(), updatedAt.toISOString());
  assert.equal(unchanged[8], "Previous Editor");

  const changed = destinationRows.get("edit-id");
  assert.equal(changed[5].toISOString(), createdAt.toISOString());
  assert.equal(changed[6], "First Admin");
  assert.ok(changed[7] instanceof Date);
  assert.equal(changed[8], "Current Admin");

  const added = destinationRows.get("new-id");
  assert.ok(added[5] instanceof Date);
  assert.equal(added[6], "Current Admin");
  assert.ok(added[7] instanceof Date);
  assert.equal(added[8], "Current Admin");
  assert.deepEqual(rowsFromInsert("pilgrimages", 9)[0].slice(0, 1), ["new-pilgrimage"]);
});

test("rolls the whole content save back if a record is invalid", async () => {
  const { pool, statements } = createRecordingPool();
  const content = {
    destinations: [null],
    pilgrimages: [],
    packages: [],
    regions: [],
    seasons: [],
    siteContent: {},
  };

  await assert.rejects(persistTiDBRelationalContent(pool, content), /Invalid destinations record/);
  assert.ok(statements.some(({ kind }) => kind === "rollback"));
  assert.ok(!statements.some(({ kind }) => kind === "commit"));
  assert.ok(statements.some(({ kind }) => kind === "release"));
});
