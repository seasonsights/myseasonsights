import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  BACKUP_TABLES,
  createDatabaseBackup,
  getBackupRetentionCount,
  listDatabaseBackups,
  readDatabaseBackup,
  restoreDatabaseBackup,
} from "./databaseBackup.js";

const columns = [
  { Field: "id", Type: "int" },
  { Field: "payload", Type: "json" },
  { Field: "created_at", Type: "datetime(3)" },
];

function clone(value) {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof Date) return new Date(value);
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]));
  }
  return value;
}

const mediaAssetColumns = [
  { Field: "media_id", Type: "char(36)", Null: "NO", Default: null },
  { Field: "url_key", Type: "varchar(255)", Null: "NO", Default: null },
  { Field: "file_name", Type: "varchar(255)", Null: "YES", Default: null },
  { Field: "content_type", Type: "varchar(100)", Null: "YES", Default: null },
  { Field: "media_type", Type: "varchar(20)", Null: "YES", Default: null },
  { Field: "byte_length", Type: "bigint unsigned", Null: "YES", Default: null },
  { Field: "sha256", Type: "char(64)", Null: "YES", Default: null },
  { Field: "created_at", Type: "timestamp", Null: "NO", Default: "CURRENT_TIMESTAMP" },
];
const mediaBlobColumns = [
  { Field: "media_id", Type: "char(36)", Null: "NO", Default: null },
  { Field: "file_data", Type: "longblob", Null: "NO", Default: null },
];
const mediaSchemas = {
  media_assets: `CREATE TABLE \`media_assets\` (
  \`media_id\` char(36) NOT NULL,
  \`url_key\` varchar(255) NOT NULL,
  \`file_name\` varchar(255) DEFAULT NULL,
  \`content_type\` varchar(100) DEFAULT NULL,
  \`media_type\` varchar(20) DEFAULT NULL,
  \`byte_length\` bigint unsigned DEFAULT NULL,
  \`sha256\` char(64) DEFAULT NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`media_id\`),
  UNIQUE KEY \`uq_media_assets_url_key\` (\`url_key\`)
) ENGINE=InnoDB`,
  media_asset_blobs: `CREATE TABLE \`media_asset_blobs\` (
  \`media_id\` char(36) NOT NULL,
  \`file_data\` longblob NOT NULL,
  PRIMARY KEY (\`media_id\`)
) ENGINE=InnoDB`,
};

function createFakePool(initialRows = {}, {
  failInsertTable = "",
  schemaOverrides = {},
  columnOverrides = {},
} = {}) {
  const database = Object.fromEntries(BACKUP_TABLES.map((table) => [table, clone(initialRows[table] || [])]));
  const schemas = Object.fromEntries(BACKUP_TABLES.map((table) => [
    table,
    schemaOverrides[table] || mediaSchemas[table] || `CREATE TABLE \`${table}\` (
      \`id\` int NOT NULL,
      \`payload\` json DEFAULT NULL,
      \`created_at\` datetime(3) DEFAULT NULL,
      PRIMARY KEY (\`id\`),
      KEY \`idx_payload\` (\`id\`)
    ) ENGINE=InnoDB AUTO_INCREMENT=1`,
  ]));
  const columnsByTable = Object.fromEntries(BACKUP_TABLES.map((table) => [
    table,
    columnOverrides[table] || (table === "media_assets"
      ? mediaAssetColumns
      : table === "media_asset_blobs"
        ? mediaBlobColumns
        : columns),
  ]));

  const readQuery = async (sql) => {
    const createMatch = sql.match(/^SHOW CREATE TABLE `([^`]+)`$/);
    if (createMatch) return [[{ "Create Table": schemas[createMatch[1]] }], []];
    const columnsMatch = sql.match(/^SHOW COLUMNS FROM `([^`]+)`$/);
    if (columnsMatch) return [columnsByTable[columnsMatch[1]].map((column) => ({ ...column })), []];
    const selectMatch = sql.match(/^SELECT \* FROM `([^`]+)`$/);
    if (selectMatch) return [clone(database[selectMatch[1]]), []];
    if (sql === "SELECT media_id, OCTET_LENGTH(file_data) AS byte_length FROM media_asset_blobs ORDER BY media_id") {
      return [database.media_asset_blobs.map(({ media_id, file_data }) => ({
        media_id,
        byte_length: file_data.length,
      })), []];
    }
    throw new Error(`Unexpected fake database query: ${sql}`);
  };

  return {
    database,
    schemas,
    columnsByTable,
    query: readQuery,
    async getConnection() {
      let transactionSnapshot;
      return {
        async beginTransaction() {
          transactionSnapshot = clone(database);
        },
        async query(sql) {
          const deleteMatch = sql.match(/^DELETE FROM `([^`]+)`$/);
          if (deleteMatch) {
            database[deleteMatch[1]] = [];
            return [{ affectedRows: 0 }, []];
          }
          return readQuery(sql);
        },
        async execute(sql, values) {
          if (sql === "SELECT SUBSTRING(file_data, ?, ?) AS file_data FROM media_asset_blobs WHERE media_id = ?") {
            const [start, length, mediaId] = values;
            const row = database.media_asset_blobs.find((item) => item.media_id === mediaId);
            return [[{
              file_data: Buffer.from(row.file_data).subarray(start - 1, start - 1 + length),
            }], []];
          }
          const insertMatch = sql.match(/^INSERT INTO `([^`]+)` \((.+)\) VALUES/);
          if (!insertMatch) throw new Error(`Unexpected fake transaction statement: ${sql}`);
          const table = insertMatch[1];
          if (table === failInsertTable) throw new Error("Simulated test database insert failure.");
          const insertedRow = {};
          const insertColumns = insertMatch[2].split(", ").map((column) => column.replace(/`/g, ""));
          insertColumns.forEach((column, index) => {
            const type = columnsByTable[table].find((item) => item.Field === column)?.Type || "";
            const value = values[index];
            insertedRow[column] = type.toLowerCase().startsWith("json") && value !== null
              ? JSON.parse(value)
              : value;
          });
          database[table].push(insertedRow);
        },
        async commit() {},
        async rollback() {
          for (const table of BACKUP_TABLES) database[table] = transactionSnapshot[table];
        },
        release() {},
      };
    },
  };
}

async function createTestDirectory(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "seasonsights-database-backup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function makeMediaRows(bytes = Buffer.from("media-backup-test-bytes")) {
  const mediaId = randomUUID();
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return {
    asset: {
      media_id: mediaId,
      url_key: `${mediaId}.jpg`,
      file_name: `${mediaId}.jpg`,
      content_type: "image/jpeg",
      media_type: "image",
      byte_length: bytes.length,
      sha256,
      created_at: "2025-01-02 03:04:05.000",
    },
    blob: { media_id: mediaId, file_data: Buffer.from(bytes) },
  };
}

function refreshChecksum(document) {
  const payload = { ...document };
  delete payload.checksum;
  document.checksum = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  return document;
}

test("creates a timestamped backup, preserves schemas and verifies its checksum", async (t) => {
  const directory = await createTestDirectory(t);
  const pool = createFakePool({
    destinations: [{
      id: 7,
      payload: { highlights: ["lake", "forest"], price: 1200 },
      created_at: new Date("2025-01-02T03:04:05.678Z"),
    }],
    site_content: [{
      id: 8,
      payload: "{\"heading\":\"SeasonSights\",\"features\":[\"tour\"]}",
      created_at: null,
    }],
    trip_prices: [{
      id: "9007199254740993",
      payload: { tripId: "destination-7", price: "1200.00" },
      created_at: null,
    }],
  });

  const metadata = await createDatabaseBackup(pool, { directory, retentionCount: 10 });
  assert.match(metadata.id, /^\d{8}T\d{6}-\d{3}Z-[0-9a-f-]{36}$/);
  assert.equal(metadata.tableCounts.destinations, 1);
  assert.equal(metadata.tableCounts.leads, 0);
  assert.equal(metadata.tableCounts.analytics_events, 0);

  const backup = await readDatabaseBackup(metadata.id, { directory });
  assert.equal(backup.tables.destinations.schema, pool.schemas.destinations);
  assert.deepEqual(backup.tables.destinations.rows[0], {
    id: 7,
    payload: { highlights: ["lake", "forest"], price: 1200 },
    created_at: "2025-01-02 03:04:05.678",
  });
  assert.deepEqual(backup.tables.site_content.rows[0].payload, {
    heading: "SeasonSights",
    features: ["tour"],
  });
  assert.equal(backup.tables.trip_prices.rows[0].id, "9007199254740993");
  assert.equal((await listDatabaseBackups({ directory })).length, 1);
});

test("rejects tampered backup data before restore", async (t) => {
  const directory = await createTestDirectory(t);
  const pool = createFakePool({ leads: [{ id: 1, payload: { name: "Traveler" }, created_at: null }] });
  const metadata = await createDatabaseBackup(pool, { directory });
  const filePath = path.join(directory, `${metadata.id}.json`);
  const backup = JSON.parse(await readFile(filePath, "utf8"));
  backup.tables.leads.rows[0].payload.name = "Changed";
  await writeFile(filePath, JSON.stringify(backup));

  await assert.rejects(
    readDatabaseBackup(metadata.id, { directory }),
    /integrity check failed/,
  );
  await assert.rejects(
    restoreDatabaseBackup(pool, metadata.id, {
      directory,
      confirmation: `RESTORE ${metadata.id}`,
    }),
    /integrity check failed/,
  );
  assert.deepEqual(pool.database.leads, [{ id: 1, payload: { name: "Traveler" }, created_at: null }]);
});

test("restores rows transactionally after creating a separate safety backup", async (t) => {
  const directory = await createTestDirectory(t);
  const originalRows = {
    destinations: [{ id: 1, payload: { title: "Original" }, created_at: null }],
    site_content: [{ id: 2, payload: { heading: "Original heading" }, created_at: null }],
    leads: [{ id: 3, payload: { phone: "private" }, created_at: null }],
  };
  const pool = createFakePool(originalRows);
  const originalBackup = await createDatabaseBackup(pool, { directory });
  pool.database.destinations[0].payload.title = "Changed after backup";
  pool.database.site_content = [];
  pool.database.leads = [];

  await assert.rejects(
    restoreDatabaseBackup(pool, originalBackup.id, { directory, confirmation: "RESTORE" }),
    /Explicit confirmation/,
  );
  const result = await restoreDatabaseBackup(pool, originalBackup.id, {
    directory,
    confirmation: `RESTORE ${originalBackup.id}`,
  });

  assert.notEqual(result.safetyBackup.id, originalBackup.id);
  assert.deepEqual(pool.database.destinations, originalRows.destinations);
  assert.deepEqual(pool.database.site_content, originalRows.site_content);
  assert.deepEqual(pool.database.leads, originalRows.leads);
  assert.deepEqual(result.tableCounts.destinations, 1);
  assert.equal((await readdir(directory)).filter((name) => name.endsWith(".json")).length, 2);
});

test("restores legacy backups without deleting analytics collected after their creation", async (t) => {
  const directory = await createTestDirectory(t);
  const pool = createFakePool({
    analytics_events: [{ id: 9, payload: { page: "/" }, created_at: null }],
    destinations: [{ id: 1, payload: { title: "Backed up" }, created_at: null }],
  });
  const backup = await createDatabaseBackup(pool, { directory });
  const filePath = path.join(directory, `${backup.id}.json`);
  const document = JSON.parse(await readFile(filePath, "utf8"));
  document.version = 1;
  delete document.tables.analytics_events;
  delete document.tables.media_assets;
  delete document.tables.media_asset_blobs;
  refreshChecksum(document);
  await writeFile(filePath, JSON.stringify(document));
  pool.database.analytics_events.push({ id: 10, payload: { page: "/new" }, created_at: null });
  const analyticsBeforeRestore = clone(pool.database.analytics_events);

  await restoreDatabaseBackup(pool, backup.id, {
    directory,
    confirmation: `RESTORE ${backup.id}`,
  });
  assert.deepEqual(pool.database.analytics_events, analyticsBeforeRestore);
  assert.deepEqual(pool.database.destinations, [{ id: 1, payload: { title: "Backed up" }, created_at: null }]);
});

test("backs up and restores binary media with exact bytes and checksums", async (t) => {
  const directory = await createTestDirectory(t);
  const originalBytes = Buffer.alloc(256 * 1024 + 2);
  for (let index = 0; index < originalBytes.length; index += 1) {
    originalBytes[index] = index % 251;
  }
  const { asset, blob } = makeMediaRows(originalBytes);
  const pool = createFakePool({
    media_assets: [asset],
    media_asset_blobs: [blob],
  });
  const backupInfo = await createDatabaseBackup(pool, { directory });
  const backup = await readDatabaseBackup(backupInfo.id, { directory });
  const binary = backup.tables.media_asset_blobs.rows[0].file_data;

  assert.equal(backup.version, 3);
  assert.equal(binary.encoding, "base64");
  assert.equal(binary.byteLength, originalBytes.length);
  assert.equal(binary.sha256, asset.sha256);
  assert.deepEqual(Buffer.from(binary.data, "base64"), originalBytes);

  const replacementBytes = Buffer.from("replacement-media");
  const replacement = makeMediaRows(replacementBytes);
  pool.database.media_assets = [{ ...replacement.asset, media_id: asset.media_id, url_key: asset.url_key }];
  pool.database.media_assets[0].sha256 = createHash("sha256").update(replacementBytes).digest("hex");
  pool.database.media_assets[0].byte_length = replacementBytes.length;
  pool.database.media_asset_blobs = [{
    media_id: asset.media_id,
    file_data: replacementBytes,
  }];

  const result = await restoreDatabaseBackup(pool, backupInfo.id, {
    directory,
    confirmation: `RESTORE ${backupInfo.id}`,
  });
  assert.equal(result.mediaIncluded, true);
  assert.equal(result.mediaRestored, true);
  assert.equal(pool.database.media_assets[0].sha256, asset.sha256);
  assert.deepEqual(pool.database.media_asset_blobs[0].file_data, originalBytes);
});

test("rejects corrupted and incomplete v3 binary data before changing tables", async (t) => {
  const directory = await createTestDirectory(t);
  const { asset, blob } = makeMediaRows();
  const pool = createFakePool({
    media_assets: [asset],
    media_asset_blobs: [blob],
    destinations: [{ id: 5, payload: { name: "unchanged" }, created_at: null }],
  });
  const backupInfo = await createDatabaseBackup(pool, { directory });
  const filePath = path.join(directory, `${backupInfo.id}.json`);
  const original = JSON.parse(await readFile(filePath, "utf8"));
  const before = clone(pool.database);

  const corrupted = clone(original);
  corrupted.tables.media_asset_blobs.rows[0].file_data.data = Buffer.from(
    "x".repeat(corrupted.tables.media_asset_blobs.rows[0].file_data.byteLength),
  ).toString("base64");
  refreshChecksum(corrupted);
  await writeFile(filePath, JSON.stringify(corrupted));
  await assert.rejects(readDatabaseBackup(backupInfo.id, { directory }), /binary checksum/);
  await assert.rejects(
    restoreDatabaseBackup(pool, backupInfo.id, {
      directory,
      confirmation: `RESTORE ${backupInfo.id}`,
    }),
    /binary checksum/,
  );
  assert.deepEqual(pool.database, before);

  const incomplete = clone(original);
  incomplete.tables.media_asset_blobs.rows = [];
  refreshChecksum(incomplete);
  await writeFile(filePath, JSON.stringify(incomplete));
  await assert.rejects(readDatabaseBackup(backupInfo.id, { directory }), /incomplete or inconsistent/);
  await assert.rejects(
    restoreDatabaseBackup(pool, backupInfo.id, {
      directory,
      confirmation: `RESTORE ${backupInfo.id}`,
    }),
    /incomplete or inconsistent/,
  );
  assert.deepEqual(pool.database, before);
});

test("v1 and v2 restores leave current media tables untouched", async (t) => {
  for (const version of [1, 2]) {
    const directory = await createTestDirectory(t);
    const { asset, blob } = makeMediaRows();
    const pool = createFakePool({
      media_assets: [asset],
      media_asset_blobs: [blob],
      destinations: [{ id: 1, payload: { title: "Backed up" }, created_at: null }],
    });
    const backupInfo = await createDatabaseBackup(pool, { directory });
    const filePath = path.join(directory, `${backupInfo.id}.json`);
    const legacy = JSON.parse(await readFile(filePath, "utf8"));
    legacy.version = version;
    delete legacy.tables.media_assets;
    delete legacy.tables.media_asset_blobs;
    if (version === 1) delete legacy.tables.analytics_events;
    refreshChecksum(legacy);
    await writeFile(filePath, JSON.stringify(legacy));

    const currentBytes = Buffer.from(`current-media-v${version}`);
    const currentSha256 = createHash("sha256").update(currentBytes).digest("hex");
    pool.database.media_assets[0] = {
      ...pool.database.media_assets[0],
      byte_length: currentBytes.length,
      sha256: currentSha256,
    };
    pool.database.media_asset_blobs[0].file_data = currentBytes;

    const result = await restoreDatabaseBackup(pool, backupInfo.id, {
      directory,
      confirmation: `RESTORE ${backupInfo.id}`,
    });
    assert.equal(result.mediaIncluded, false);
    assert.equal(result.mediaRestored, false);
    assert.equal(pool.database.media_assets[0].sha256, currentSha256);
    assert.deepEqual(pool.database.media_asset_blobs[0].file_data, currentBytes);
  }
});

test("restores pre-notification lead backups with safe defaults for added status columns", async (t) => {
  const directory = await createTestDirectory(t);
  const legacyLeadColumns = [
    { Field: "id", Type: "char(36)", Null: "NO", Default: null },
    { Field: "custom_fields", Type: "json", Null: "YES", Default: null },
    { Field: "created_at", Type: "timestamp", Null: "NO", Default: "CURRENT_TIMESTAMP" },
  ];
  const legacyLeadSchema = `CREATE TABLE \`leads\` (
  \`id\` char(36) NOT NULL,
  \`custom_fields\` json DEFAULT NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB`;
  const notificationColumnDefinitions = [
    ["admin_email_status", "varchar(24)", "NO", "legacy", "varchar(24) NOT NULL DEFAULT 'legacy'"],
    ["customer_email_status", "varchar(24)", "NO", "not_applicable", "varchar(24) NOT NULL DEFAULT 'not_applicable'"],
    ["admin_email_attempts", "int unsigned", "NO", "0", "int unsigned NOT NULL DEFAULT 0"],
    ["customer_email_attempts", "int unsigned", "NO", "0", "int unsigned NOT NULL DEFAULT 0"],
    ["admin_email_error", "varchar(40)", "YES", null, "varchar(40) DEFAULT NULL"],
    ["customer_email_error", "varchar(40)", "YES", null, "varchar(40) DEFAULT NULL"],
    ["admin_email_last_attempt_at", "datetime(3)", "YES", null, "datetime(3) DEFAULT NULL"],
    ["customer_email_last_attempt_at", "datetime(3)", "YES", null, "datetime(3) DEFAULT NULL"],
  ];
  const notificationDefinitions = notificationColumnDefinitions
    .map(([name, , , , definition]) => `  \`${name}\` ${definition},`)
    .join("\n");
  const upgradedLeadSchema = legacyLeadSchema.replace(
    "  `created_at`",
    `${notificationDefinitions}\n  \`created_at\``,
  );
  const pool = createFakePool({
    leads: [{
      id: "123e4567-e89b-42d3-a456-426614174000",
      custom_fields: { email: "traveller@example.com" },
      created_at: "2025-01-02 03:04:05.000",
    }],
  }, {
    schemaOverrides: { leads: legacyLeadSchema },
    columnOverrides: { leads: legacyLeadColumns },
  });
  const backup = await createDatabaseBackup(pool, { directory });

  pool.schemas.leads = upgradedLeadSchema;
  pool.columnsByTable.leads = [
    ...legacyLeadColumns.slice(0, 2),
    ...notificationColumnDefinitions.map(([Field, Type, Null, Default]) => ({ Field, Type, Null, Default })),
    legacyLeadColumns[2],
  ];
  pool.database.leads = [{
    id: "223e4567-e89b-42d3-a456-426614174000",
    custom_fields: { email: "other@example.com" },
    admin_email_status: "sent",
    customer_email_status: "sent",
    admin_email_attempts: 1,
    customer_email_attempts: 1,
    admin_email_error: null,
    customer_email_error: null,
    admin_email_last_attempt_at: null,
    customer_email_last_attempt_at: null,
    created_at: "2025-01-03 04:05:06.000",
  }];

  await restoreDatabaseBackup(pool, backup.id, {
    directory,
    confirmation: `RESTORE ${backup.id}`,
  });

  assert.deepEqual(pool.database.leads, [{
    id: "123e4567-e89b-42d3-a456-426614174000",
    custom_fields: { email: "traveller@example.com" },
    admin_email_status: "legacy",
    customer_email_status: "not_applicable",
    admin_email_attempts: 0,
    customer_email_attempts: 0,
    admin_email_error: null,
    customer_email_error: null,
    admin_email_last_attempt_at: null,
    customer_email_last_attempt_at: null,
    created_at: "2025-01-02 03:04:05.000",
  }]);
});

test("restores legacy trip backups with null audit metadata", async (t) => {
  const directory = await createTestDirectory(t);
  const tripAuditColumns = [
    { Field: "id", Type: "varchar(191)", Null: "NO", Default: null },
    { Field: "name", Type: "varchar(255)", Null: "YES", Default: null },
    { Field: "state", Type: "varchar(191)", Null: "YES", Default: null },
    { Field: "region", Type: "varchar(191)", Null: "YES", Default: null },
    { Field: "record_json", Type: "json", Null: "NO", Default: null },
    {
      Field: "updated_at",
      Type: "timestamp",
      Null: "NO",
      Default: "CURRENT_TIMESTAMP",
    },
  ];
  const createLegacyTripSchema = (table) => `CREATE TABLE \`${table}\` (
  \`id\` varchar(191) NOT NULL,
  \`name\` varchar(255) DEFAULT NULL,
  \`state\` varchar(191) DEFAULT NULL,
  \`region\` varchar(191) DEFAULT NULL,
  \`record_json\` json NOT NULL,
  \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB AUTO_INCREMENT=1`;
  const legacySchemas = {
    destinations: createLegacyTripSchema("destinations"),
    pilgrimages: createLegacyTripSchema("pilgrimages"),
  };
  const liveAuditColumns = [
    { Field: "created_at", Type: "datetime(3)", Null: "YES", Default: null },
    { Field: "created_by", Type: "varchar(120)", Null: "YES", Default: null },
    { Field: "updated_by", Type: "varchar(120)", Null: "YES", Default: null },
  ];
  const liveSchemas = Object.fromEntries(Object.entries(legacySchemas).map(([table, schema]) => [
    table,
    schema.replace(
      "  PRIMARY KEY",
      `  \`created_at\` datetime(3) DEFAULT NULL,
  \`created_by\` varchar(120) DEFAULT NULL,
  \`updated_by\` varchar(120) DEFAULT NULL,
  PRIMARY KEY`,
    ),
  ]));
  const pool = createFakePool({
    destinations: [{
      id: "dest-1",
      name: "Ranthambore",
      state: "Rajasthan",
      region: "North India",
      record_json: { id: "dest-1", name: "Ranthambore" },
      updated_at: "2025-01-02 03:04:05.000",
    }],
    pilgrimages: [{
      id: "pil-1",
      name: "Temple",
      state: "Uttar Pradesh",
      region: "North India",
      record_json: { id: "pil-1", name: "Temple" },
      updated_at: "2025-01-02 03:04:05.000",
    }],
  }, {
    schemaOverrides: legacySchemas,
    columnOverrides: {
      destinations: tripAuditColumns,
      pilgrimages: tripAuditColumns,
    },
  });
  const backup = await createDatabaseBackup(pool, { directory });

  for (const table of ["destinations", "pilgrimages"]) {
    pool.schemas[table] = liveSchemas[table];
    pool.columnsByTable[table] = [
      ...tripAuditColumns.slice(0, 5),
      ...liveAuditColumns,
      tripAuditColumns[5],
    ];
  }
  pool.database.destinations[0] = {
    ...pool.database.destinations[0],
    created_at: "2025-03-04 05:06:07.000",
    created_by: "Current Admin",
    updated_by: "Current Admin",
  };
  pool.database.pilgrimages[0] = {
    ...pool.database.pilgrimages[0],
    created_at: "2025-03-04 05:06:07.000",
    created_by: "Current Admin",
    updated_by: "Current Admin",
  };

  await restoreDatabaseBackup(pool, backup.id, {
    directory,
    confirmation: `RESTORE ${backup.id}`,
  });

  for (const table of ["destinations", "pilgrimages"]) {
    assert.equal(pool.database[table][0].created_at, null);
    assert.equal(pool.database[table][0].created_by, null);
    assert.equal(pool.database[table][0].updated_by, null);
    assert.deepEqual(pool.database[table][0].record_json, {
      id: table === "destinations" ? "dest-1" : "pil-1",
      name: table === "destinations" ? "Ranthambore" : "Temple",
    });
  }
});

test("rejects schema mismatches without deleting records", async (t) => {
  const directory = await createTestDirectory(t);
  const pool = createFakePool({ destinations: [{ id: 1, payload: {}, created_at: null }] });
  const backup = await createDatabaseBackup(pool, { directory });
  const before = clone(pool.database);
  pool.schemas.destinations = pool.schemas.destinations.replace("idx_payload", "changed_index");

  await assert.rejects(
    restoreDatabaseBackup(pool, backup.id, {
      directory,
      confirmation: `RESTORE ${backup.id}`,
    }),
    { status: 409 },
  );
  assert.deepEqual(pool.database, before);
  assert.equal((await listDatabaseBackups({ directory })).length, 1);
});

test("validates configurable backup retention", () => {
  assert.equal(getBackupRetentionCount(undefined), 10);
  assert.equal(getBackupRetentionCount("3"), 3);
  assert.throws(() => getBackupRetentionCount("0"), /between 1 and 1000/);
  assert.throws(() => getBackupRetentionCount("many"), /between 1 and 1000/);
});

test("prunes old backups only after a new backup verifies", async (t) => {
  const directory = await createTestDirectory(t);
  const pool = createFakePool();
  const first = await createDatabaseBackup(pool, { directory, retentionCount: 2 });
  const second = await createDatabaseBackup(pool, { directory, retentionCount: 2 });
  const third = await createDatabaseBackup(pool, { directory, retentionCount: 1 });

  assert.deepEqual(
    (await listDatabaseBackups({ directory })).map(({ id }) => id),
    [third.id],
  );
  await assert.rejects(readDatabaseBackup(first.id, { directory }), { status: 404 });
  await assert.rejects(readDatabaseBackup(second.id, { directory }), { status: 404 });
});

test("rolls back a restore if any row insert fails", async (t) => {
  const directory = await createTestDirectory(t);
  const originalRows = {
    destinations: [{ id: 1, payload: { title: "Backed up" }, created_at: null }],
  };
  const pool = createFakePool(originalRows, { failInsertTable: "destinations" });
  const backup = await createDatabaseBackup(createFakePool(originalRows), { directory });
  pool.database.destinations[0].payload.title = "Current before restore";
  const before = clone(pool.database);

  await assert.rejects(
    restoreDatabaseBackup(pool, backup.id, {
      directory,
      confirmation: `RESTORE ${backup.id}`,
    }),
    /Simulated test database insert failure/,
  );
  assert.deepEqual(pool.database, before);
});

test("rolls back media metadata when binary restore insertion fails", async (t) => {
  const directory = await createTestDirectory(t);
  const sourceMedia = makeMediaRows(Buffer.from("backup-media"));
  const currentMedia = makeMediaRows(Buffer.from("current-media"));
  const pool = createFakePool({
    media_assets: [currentMedia.asset],
    media_asset_blobs: [currentMedia.blob],
  }, { failInsertTable: "media_asset_blobs" });
  const sourcePool = createFakePool({
    media_assets: [sourceMedia.asset],
    media_asset_blobs: [sourceMedia.blob],
  });
  const backup = await createDatabaseBackup(sourcePool, { directory });
  const before = clone(pool.database);

  await assert.rejects(
    restoreDatabaseBackup(pool, backup.id, {
      directory,
      confirmation: `RESTORE ${backup.id}`,
    }),
    /Simulated test database insert failure/,
  );
  assert.deepEqual(pool.database, before);
});
