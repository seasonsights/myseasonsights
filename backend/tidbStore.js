import mysql from "mysql2/promise";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isValidMediaSignature } from "./chunkedMediaUpload.js";
import { createTiDBAnalyticsRepository } from "./analytics.js";
import {
  createDatabaseBackup,
  getBackupRetentionCount,
  listDatabaseBackups,
  readDatabaseBackup,
  restoreDatabaseBackup,
} from "./databaseBackup.js";
import {
  createTiDBDatabaseBackup,
  listTiDBDatabaseBackups,
  readTiDBDatabaseBackup,
  streamTiDBDatabaseBackup,
  restoreTiDBDatabaseBackup,
} from "./tidbBackupStore.js";

const configKeys = ["TIDB_HOST", "TIDB_USER", "TIDB_PASSWORD", "TIDB_DATABASE"];
const referenceContentKeys = {
  states: "__system.states",
  attractions: "__system.attractions",
};
let pool = null;
let analyticsRepository = null;
let isConfigured = false;
let initialized = false;
let lastRateLimitCleanupAt = 0;

export function isTiDBConfigured() {
  return isConfigured;
}

function requireTiDBPool(operation) {
  if (!pool || !isConfigured) {
    const error = new Error(`TiDB must be initialized before ${operation}.`);
    error.status = 503;
    throw error;
  }
  return pool;
}

export function getTiDBBackupRetentionCount() {
  return getBackupRetentionCount();
}

export async function createTiDBBackup() {
  return createTiDBDatabaseBackup(requireTiDBPool("creating a TiDB database backup"), {
    retentionCount: getTiDBBackupRetentionCount(),
  });
}

export async function listTiDBBackups() {
  return listTiDBDatabaseBackups(requireTiDBPool("listing TiDB database backups"));
}

export async function readTiDBBackup(id) {
  return readTiDBDatabaseBackup(requireTiDBPool("reading a TiDB database backup"), id);
}

export async function streamTiDBBackup(id, writeChunk) {
  return streamTiDBDatabaseBackup(requireTiDBPool("streaming a TiDB database backup"), id, writeChunk);
}

export async function restoreTiDBBackup(id, options) {
  return restoreTiDBDatabaseBackup(
    requireTiDBPool("restoring a TiDB database backup"),
    id,
    options?.confirmation,
  );
}

export async function checkTiDBHealth() {
  if (!isConfigured || !pool) return false;
  await pool.query("SELECT 1");
  return true;
}

export async function initializeTiDB() {
  if (initialized) return isConfigured;
  const configuredKeys = configKeys.filter((key) => Boolean(process.env[key]));
  if (configuredKeys.length === 0) {
    initialized = true;
    return false;
  }
  if (configuredKeys.length !== configKeys.length) {
    const missingKeys = configKeys.filter((key) => !process.env[key]);
    throw new Error(`TiDB configuration is incomplete. Set: ${missingKeys.join(", ")}.`);
  }

  pool = mysql.createPool({
    host: process.env.TIDB_HOST,
    port: Number(process.env.TIDB_PORT) || 4000,
    user: process.env.TIDB_USER,
    password: process.env.TIDB_PASSWORD,
    database: process.env.TIDB_DATABASE,
    ssl: { rejectUnauthorized: true },
    waitForConnections: true,
    connectionLimit: Number(process.env.TIDB_CONNECTION_LIMIT) || 5,
    connectTimeout: 15000,
    timezone: "Z",
    supportBigNumbers: true,
    bigNumberStrings: true,
  });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS application_content (
      id TINYINT NOT NULL PRIMARY KEY,
      content_json JSON NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS leads (
      id CHAR(36) NOT NULL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      phone VARCHAR(30),
      destination VARCHAR(160),
      travel_date DATE,
      travelers VARCHAR(100),
      delivery_method VARCHAR(20) NOT NULL,
      custom_fields JSON,
      delivery_status VARCHAR(30) NOT NULL DEFAULT 'received',
      admin_email_status VARCHAR(24) NOT NULL DEFAULT 'legacy',
      customer_email_status VARCHAR(24) NOT NULL DEFAULT 'not_applicable',
      admin_email_attempts INT UNSIGNED NOT NULL DEFAULT 0,
      customer_email_attempts INT UNSIGNED NOT NULL DEFAULT 0,
      admin_email_error VARCHAR(40) NULL,
      customer_email_error VARCHAR(40) NULL,
      admin_email_last_attempt_at DATETIME(3) NULL,
      customer_email_last_attempt_at DATETIME(3) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_leads_created (created_at),
      KEY idx_leads_status (delivery_status),
      KEY idx_leads_phone_created (phone, created_at)
    )
  `);
  await ensureColumn("leads", "admin_email_status", "admin_email_status VARCHAR(24) NOT NULL DEFAULT 'legacy'");
  await ensureColumn("leads", "customer_email_status", "customer_email_status VARCHAR(24) NOT NULL DEFAULT 'not_applicable'");
  await ensureColumn("leads", "admin_email_attempts", "admin_email_attempts INT UNSIGNED NOT NULL DEFAULT 0");
  await ensureColumn("leads", "customer_email_attempts", "customer_email_attempts INT UNSIGNED NOT NULL DEFAULT 0");
  await ensureColumn("leads", "admin_email_error", "admin_email_error VARCHAR(40) NULL");
  await ensureColumn("leads", "customer_email_error", "customer_email_error VARCHAR(40) NULL");
  await ensureColumn("leads", "admin_email_last_attempt_at", "admin_email_last_attempt_at DATETIME(3) NULL");
  await ensureColumn("leads", "customer_email_last_attempt_at", "customer_email_last_attempt_at DATETIME(3) NULL");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_credentials (
      id TINYINT NOT NULL PRIMARY KEY,
      password_salt CHAR(32) NOT NULL,
      password_hash CHAR(128) NOT NULL,
      admin_name VARCHAR(120) NULL,
      admin_email VARCHAR(254) NULL,
      reset_token_hash CHAR(64) NULL,
      reset_token_expires_at DATETIME(3) NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP
    )
  `);
  await ensureColumn("admin_credentials", "admin_name", "admin_name VARCHAR(120) NULL");
  await ensureColumn("admin_credentials", "admin_email", "admin_email VARCHAR(254) NULL");
  await ensureColumn("admin_credentials", "login_id", "login_id VARCHAR(120) NULL");
  const bootstrapLoginId = process.env.ADMIN_LOGIN_ID?.trim();
  if (bootstrapLoginId) {
    if (bootstrapLoginId.length > 120 || /[\u0000-\u001f\u007f]/.test(bootstrapLoginId)) {
      throw new Error("ADMIN_LOGIN_ID must be between 1 and 120 characters and contain no control characters.");
    }
    await pool.execute(
      `UPDATE admin_credentials SET login_id = ?
       WHERE id = 1 AND (login_id IS NULL OR TRIM(login_id) = '')`,
      [bootstrapLoginId],
    );
  }
  if (!(await hasUniqueColumnIndex("admin_credentials", "login_id"))) {
    await pool.query(
      "ALTER TABLE admin_credentials ADD UNIQUE KEY uq_admin_credentials_login_id (login_id)",
    );
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS request_limits (
      scope VARCHAR(32) NOT NULL,
      key_hash CHAR(64) NOT NULL,
      window_started_at DATETIME(3) NOT NULL,
      attempt_count INT UNSIGNED NOT NULL DEFAULT 0,
      blocked_until DATETIME(3) NULL,
      expires_at DATETIME(3) NOT NULL,
      PRIMARY KEY (scope, key_hash),
      KEY idx_request_limits_expires (expires_at)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS analytics_events (
      event_id CHAR(36) NOT NULL PRIMARY KEY,
      visitor_hash CHAR(64) NOT NULL,
      session_hash CHAR(64) NOT NULL,
      page_path VARCHAR(512) NOT NULL,
      page_title VARCHAR(200) NULL,
      referrer_origin VARCHAR(255) NULL,
      device_category VARCHAR(16) NOT NULL,
      destination_type VARCHAR(20) NULL,
      destination_id VARCHAR(191) NULL,
      viewed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_analytics_viewed_at (viewed_at),
      KEY idx_analytics_page_date (page_path, viewed_at),
      KEY idx_analytics_destination_date (destination_type, destination_id, viewed_at)
    )
  `);
  await ensureRelationalSchema();
  await pool.query("SELECT 1");
  analyticsRepository = createTiDBAnalyticsRepository(
    pool,
    process.env.RATE_LIMIT_SECRET || process.env.TIDB_PASSWORD,
  );
  isConfigured = true;
  initialized = true;
  return true;
}

async function ensureRelationalSchema() {
  const statements = [
    `CREATE TABLE IF NOT EXISTS destinations (
      id VARCHAR(191) NOT NULL PRIMARY KEY,
      name VARCHAR(255),
      state VARCHAR(191),
      region VARCHAR(191),
      record_json JSON NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,
      created_at DATETIME(3) NULL,
      created_by VARCHAR(120) NULL,
      updated_by VARCHAR(120) NULL
    )`,
    `CREATE TABLE IF NOT EXISTS pilgrimages (
      id VARCHAR(191) NOT NULL PRIMARY KEY,
      name VARCHAR(255),
      state VARCHAR(191),
      region VARCHAR(191),
      record_json JSON NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,
      created_at DATETIME(3) NULL,
      created_by VARCHAR(120) NULL,
      updated_by VARCHAR(120) NULL
    )`,
    `CREATE TABLE IF NOT EXISTS packages (
      id VARCHAR(100) NOT NULL PRIMARY KEY,
      title VARCHAR(180),
      description TEXT,
      label VARCHAR(100),
      icon VARCHAR(80),
      image_url VARCHAR(1000),
      theme VARCHAR(40),
      overview TEXT,
      highlights JSON,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      sort_order INT NOT NULL DEFAULT 0,
      record_json JSON
    )`,
    `CREATE TABLE IF NOT EXISTS regions (
      id VARCHAR(191) NOT NULL PRIMARY KEY,
      name VARCHAR(255),
      record_json JSON NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS seasons (
      id VARCHAR(191) NOT NULL PRIMARY KEY,
      name VARCHAR(255),
      record_json JSON NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS trip_prices (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      trip_type VARCHAR(20) NOT NULL DEFAULT 'destination',
      trip_id VARCHAR(191) NOT NULL,
      option_key VARCHAR(20) NOT NULL,
      price_basis VARCHAR(20) NOT NULL,
      base_price DECIMAL(12, 2),
      discount_percent INT NOT NULL DEFAULT 0,
      price_json JSON,
      UNIQUE KEY uq_trip_price_dimension (trip_type, trip_id, option_key, price_basis),
      KEY idx_trip_prices_trip (trip_id)
    )`,
    `CREATE TABLE IF NOT EXISTS trip_media (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      migration_key CHAR(64),
      trip_type VARCHAR(20) NOT NULL,
      trip_id VARCHAR(191) NOT NULL,
      media_role VARCHAR(20) NOT NULL,
      media_type VARCHAR(30) NOT NULL,
      media_url TEXT,
      alt_text VARCHAR(255),
      sort_order INT NOT NULL DEFAULT 0,
      media_json JSON,
      UNIQUE KEY uq_trip_media_migration_key (migration_key),
      KEY idx_trip_media_order (trip_type, trip_id, sort_order)
    )`,
    `CREATE TABLE IF NOT EXISTS site_content (
      content_key VARCHAR(255) NOT NULL PRIMARY KEY,
      content_json JSON NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS hero_slides (
      page_key VARCHAR(255) NOT NULL,
      slide_id VARCHAR(191) NOT NULL,
      position INT UNSIGNED NOT NULL,
      media_type VARCHAR(30),
      media_url TEXT,
      slide_json JSON NOT NULL,
      PRIMARY KEY (page_key, slide_id),
      KEY idx_hero_slides_position (page_key, position)
    )`,
    `CREATE TABLE IF NOT EXISTS media_assets (
      media_id CHAR(36) NOT NULL PRIMARY KEY,
      url_key VARCHAR(255) NOT NULL,
      file_name VARCHAR(255),
      content_type VARCHAR(100),
      media_type VARCHAR(20),
      byte_length BIGINT UNSIGNED,
      sha256 CHAR(64),
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_media_assets_url_key (url_key)
    )`,
    `CREATE TABLE IF NOT EXISTS media_asset_blobs (
      media_id CHAR(36) NOT NULL PRIMARY KEY,
      file_data LONGBLOB NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS admin_sessions (
      session_hash CHAR(64) NOT NULL PRIMARY KEY,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      expires_at DATETIME(3) NOT NULL,
      revoked_at DATETIME(3) NULL,
      KEY idx_admin_sessions_expiry (expires_at)
    )`,
    `CREATE TABLE IF NOT EXISTS media_upload_sessions (
      upload_id CHAR(36) NOT NULL PRIMARY KEY,
      media_id CHAR(36) NOT NULL,
      url_key VARCHAR(255) NOT NULL,
      file_name VARCHAR(255) NOT NULL,
      content_type VARCHAR(100) NOT NULL,
      media_type VARCHAR(20) NOT NULL,
      byte_length BIGINT UNSIGNED NOT NULL,
      chunk_size INT UNSIGNED NOT NULL,
      chunk_count INT UNSIGNED NOT NULL,
      received_bytes BIGINT UNSIGNED NOT NULL DEFAULT 0,
      received_chunks INT UNSIGNED NOT NULL DEFAULT 0,
      expected_sha256 CHAR(64) NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'uploading',
      result_url VARCHAR(255) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      expires_at DATETIME(3) NOT NULL,
      UNIQUE KEY uq_media_upload_url_key (url_key),
      KEY idx_media_upload_status_expiry (status, expires_at)
    )`,
    `CREATE TABLE IF NOT EXISTS media_upload_chunks (
      upload_id CHAR(36) NOT NULL,
      chunk_index INT UNSIGNED NOT NULL,
      chunk_size INT UNSIGNED NOT NULL,
      chunk_sha256 CHAR(64) NOT NULL,
      chunk_data LONGBLOB NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (upload_id, chunk_index),
      KEY idx_media_upload_chunks_upload (upload_id)
    )`,
    `CREATE TABLE IF NOT EXISTS database_backups (
      backup_id VARCHAR(191) NOT NULL PRIMARY KEY,
      format VARCHAR(80) NOT NULL,
      version INT UNSIGNED NOT NULL,
      created_at DATETIME(3) NOT NULL,
      size_bytes BIGINT UNSIGNED NOT NULL,
      checksum CHAR(64) NOT NULL,
      status VARCHAR(20) NOT NULL,
      table_counts JSON NULL,
      media_count INT UNSIGNED NOT NULL DEFAULT 0,
      KEY idx_database_backups_created (created_at),
      KEY idx_database_backups_status (status)
    )`,
    `CREATE TABLE IF NOT EXISTS database_backup_blobs (
      backup_id VARCHAR(191) NOT NULL,
      chunk_index INT UNSIGNED NOT NULL,
      chunk_size INT UNSIGNED NOT NULL,
      chunk_sha256 CHAR(64) NOT NULL,
      chunk_data LONGBLOB NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (backup_id, chunk_index),
      KEY idx_database_backup_blobs_backup (backup_id)
    )`,
  ];

  for (const statement of statements) {
    await pool.query(statement);
  }

  if (!(await hasIndex("leads", "idx_leads_phone_created"))) {
    await pool.query("ALTER TABLE leads ADD KEY idx_leads_phone_created (phone, created_at)");
  }

  await ensureColumn("packages", "icon", "icon VARCHAR(80) NULL");
  await ensureColumn("packages", "record_json", "record_json JSON NULL");
  for (const table of ["destinations", "pilgrimages"]) {
    await ensureColumn(table, "created_at", "created_at DATETIME(3) NULL");
    await ensureColumn(table, "created_by", "created_by VARCHAR(120) NULL");
    await ensureColumn(table, "updated_by", "updated_by VARCHAR(120) NULL");
  }

  await ensureColumn("trip_prices", "trip_type", "trip_type VARCHAR(20) NOT NULL DEFAULT 'destination'");
  await ensureColumn("trip_prices", "price_json", "price_json JSON NULL");
  await ensureNullableColumn("trip_prices", "base_price", "DECIMAL(12, 2)");
  const hasOldPriceUnique = await hasIndex("trip_prices", "uq_trip_price_option");
  if (hasOldPriceUnique) await pool.query("ALTER TABLE trip_prices DROP INDEX uq_trip_price_option");
  if (!(await hasIndex("trip_prices", "uq_trip_price_dimension"))) {
    await pool.query(
      "ALTER TABLE trip_prices ADD UNIQUE KEY uq_trip_price_dimension (trip_type, trip_id, option_key, price_basis)",
    );
  }

  await ensureColumn("trip_media", "trip_type", "trip_type VARCHAR(20) NOT NULL DEFAULT 'destination'");
  await ensureColumn("trip_media", "media_type", "media_type VARCHAR(30) NOT NULL DEFAULT 'image'");
  await ensureColumn("trip_media", "media_json", "media_json JSON NULL");
  await ensureColumn("trip_media", "migration_key", "migration_key CHAR(64) NULL");
  await ensureNullableColumn("trip_media", "media_url", "TEXT");
  if (!(await hasIndex("trip_media", "uq_trip_media_migration_key"))) {
    await pool.query(
      "ALTER TABLE trip_media ADD UNIQUE KEY uq_trip_media_migration_key (migration_key)",
    );
  }
}

async function hasColumn(tableName, columnName) {
  const [rows] = await pool.execute(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ? LIMIT 1`,
    [tableName, columnName],
  );
  return rows.length > 0;
}

async function ensureColumn(tableName, columnName, definition) {
  if (!(await hasColumn(tableName, columnName))) {
    await pool.query(`ALTER TABLE ${tableName} ADD COLUMN ${definition}`);
  }
}

async function ensureNullableColumn(tableName, columnName, columnType) {
  const [rows] = await pool.execute(
    `SELECT is_nullable, data_type FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
    [tableName, columnName],
  );
  if (!rows.length) throw new Error(`Missing expected column ${tableName}.${columnName}.`);
  const isNullable = rows[0].IS_NULLABLE || rows[0].is_nullable;
  const dataType = String(rows[0].DATA_TYPE || rows[0].data_type).toLowerCase();
  const expectedType = columnType.toLowerCase().split("(")[0];
  if (isNullable !== "YES" || dataType !== expectedType) {
    await pool.query(`ALTER TABLE ${tableName} MODIFY COLUMN ${columnName} ${columnType} NULL`);
  }
}

async function hasIndex(tableName, indexName) {
  const [rows] = await pool.execute(
    `SELECT 1 FROM information_schema.statistics
     WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ? LIMIT 1`,
    [tableName, indexName],
  );
  return rows.length > 0;
}

async function hasUniqueColumnIndex(tableName, columnName) {
  const [rows] = await pool.execute(
    `SELECT index_name FROM information_schema.statistics
     WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ? AND non_unique = 0
     LIMIT 1`,
    [tableName, columnName],
  );
  return rows.length > 0;
}

function assertRecordArray(content, key) {
  if (!Array.isArray(content[key])) {
    throw new Error(`application_content field "${key}" must be an array.`);
  }
  return content[key];
}

function recordId(record, collection, index) {
  const id = typeof record?.id === "string" || typeof record?.id === "number"
    ? String(record.id).trim()
    : "";
  if (id) return id;
  const label = record?.name || record?.title || `${collection}-${index + 1}`;
  const fallback = String(label).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (!fallback) throw new Error(`Cannot determine an ID for ${collection} record ${index + 1}.`);
  return fallback;
}

function jsonValue(value) {
  return JSON.stringify(value);
}

function mergeMissingDefaults(defaultValue, savedValue) {
  if (Array.isArray(defaultValue)) {
    return Array.isArray(savedValue) ? savedValue : JSON.parse(JSON.stringify(defaultValue));
  }
  if (!defaultValue || typeof defaultValue !== "object") {
    return savedValue === undefined ? defaultValue : savedValue;
  }
  if (!savedValue || typeof savedValue !== "object" || Array.isArray(savedValue)) {
    return savedValue === undefined ? JSON.parse(JSON.stringify(defaultValue)) : savedValue;
  }

  const merged = { ...defaultValue, ...savedValue };
  for (const [key, value] of Object.entries(defaultValue)) {
    merged[key] = mergeMissingDefaults(value, savedValue[key]);
  }
  return merged;
}

function toPriceAmount(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const normalized = value.replace(/[^\d.-]/g, "");
  if (!normalized || !Number.isFinite(Number(normalized))) return null;
  return Number(normalized);
}

const relationalWriteBatchSize = 50;

async function executeBulkRows(connection, insertStatement, rows, duplicateClause = "") {
  for (let offset = 0; offset < rows.length; offset += relationalWriteBatchSize) {
    const batch = rows.slice(offset, offset + relationalWriteBatchSize);
    const columnCount = batch[0].length;
    if (batch.some((row) => row.length !== columnCount)) {
      throw new Error("Cannot save rows with inconsistent column counts.");
    }
    const rowPlaceholders = `(${Array(columnCount).fill("?").join(", ")})`;
    const values = batch.map(() => rowPlaceholders).join(", ");
    await connection.execute(
      `${insertStatement} VALUES ${values}${duplicateClause}`,
      batch.flat(),
    );
  }
  return rows.length;
}

async function upsertRecords(connection, table, records, collection, auditById = null) {
  const rows = [];
  let columns;
  let duplicateClause;
  for (const [index, record] of records.entries()) {
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      throw new Error(`Invalid ${collection} record at index ${index}.`);
    }
    const id = recordId(record, collection, index);
    if (table === "destinations" || table === "pilgrimages") {
      if (auditById) {
        const audit = auditById.get(id);
        if (!audit) throw new Error(`Audit metadata is missing for ${collection} record "${id}".`);
        columns = "(id, name, state, region, record_json, created_at, created_by, updated_at, updated_by)";
        duplicateClause = ` ON DUPLICATE KEY UPDATE name = VALUES(name), state = VALUES(state),
          region = VALUES(region), record_json = VALUES(record_json),
          created_at = VALUES(created_at), created_by = VALUES(created_by),
          updated_at = VALUES(updated_at), updated_by = VALUES(updated_by)`;
        rows.push([
          id,
          record.name || null,
          record.state || null,
          record.region || null,
          jsonValue(record),
          audit.createdAt,
          audit.createdBy,
          audit.updatedAt,
          audit.updatedBy,
        ]);
      } else {
        columns = "(id, name, state, region, record_json)";
        duplicateClause = ` ON DUPLICATE KEY UPDATE name = VALUES(name), state = VALUES(state),
          region = VALUES(region), record_json = VALUES(record_json)`;
        rows.push([id, record.name || null, record.state || null, record.region || null, jsonValue(record)]);
      }
    } else if (table === "packages") {
      columns = `(
        id, title, description, label, icon, image_url, theme, overview,
        highlights, sort_order, record_json
      )`;
      duplicateClause = ` ON DUPLICATE KEY UPDATE title = VALUES(title), description = VALUES(description),
        label = VALUES(label), icon = VALUES(icon), image_url = VALUES(image_url),
        theme = VALUES(theme), overview = VALUES(overview), highlights = VALUES(highlights),
        sort_order = VALUES(sort_order), record_json = VALUES(record_json)`;
      rows.push([
        id,
        record.title || record.name || null,
        record.description || null,
        record.label || null,
        record.icon || null,
        record.image || record.image_url || null,
        record.theme || null,
        record.overview || null,
        record.highlights ? jsonValue(record.highlights) : null,
        index,
        jsonValue(record),
      ]);
    } else {
      columns = "(id, name, record_json)";
      duplicateClause = " ON DUPLICATE KEY UPDATE name = VALUES(name), record_json = VALUES(record_json)";
      rows.push([id, record.name || record.title || null, jsonValue(record)]);
    }
  }
  if (!columns) return 0;
  return executeBulkRows(connection, `INSERT INTO ${table} ${columns}`, rows, duplicateClause);
}

async function loadTripAuditRows(connection, table) {
  const [rows] = await connection.execute(
    `SELECT id, record_json, created_at, created_by, updated_at, updated_by FROM ${table}`,
  );
  return new Map(rows.map((row) => [String(row.id), row]));
}

function createTripAuditMap(records, existingById, actor, savedAt) {
  const auditById = new Map();
  for (const [index, record] of records.entries()) {
    const id = recordId(record, "trip", index);
    const existing = existingById.get(id);
    const unchanged = existing && isDeepStrictEqual(parseJson(existing.record_json), record);
    auditById.set(id, {
      createdAt: existing ? existing.created_at : savedAt,
      createdBy: existing ? existing.created_by : actor,
      updatedAt: unchanged ? existing.updated_at : savedAt,
      updatedBy: unchanged ? existing.updated_by : actor,
    });
  }
  return auditById;
}

async function upsertTripPrices(connection, tripType, trips) {
  const rows = [];
  for (const [index, trip] of trips.entries()) {
    const tripId = recordId(trip, tripType, index);
    const priceSets = [
      ["group", trip.groupPrices, trip.groupPriceDiscounts],
      ["trip_type", trip.tripTypePrices, trip.tripTypePriceDiscounts],
    ];
    for (const [priceType, prices, discounts] of priceSets) {
      if (!prices || typeof prices !== "object" || Array.isArray(prices)) continue;
      for (const [priceKey, amount] of Object.entries(prices)) {
        const discount = Number(discounts?.[priceKey]);
        const discountPercent = Number.isInteger(discount) && discount >= 0 && discount <= 100
          ? discount
          : 0;
        const priceRecord = { amount, discountPercent };
        rows.push([
          tripType,
          tripId,
          priceKey,
          priceType,
          toPriceAmount(amount),
          discountPercent,
          jsonValue(priceRecord),
        ]);
      }
    }
    if (trip.price !== undefined && trip.price !== null && trip.price !== "") {
      rows.push([
        tripType,
        tripId,
        "base",
        "legacy",
        toPriceAmount(trip.price),
        0,
        jsonValue({ amount: trip.price }),
      ]);
    }
  }
  return executeBulkRows(
    connection,
    `INSERT INTO trip_prices (
      trip_type, trip_id, option_key, price_basis, base_price, discount_percent, price_json
    )`,
    rows,
    ` ON DUPLICATE KEY UPDATE base_price = VALUES(base_price),
      discount_percent = VALUES(discount_percent), price_json = VALUES(price_json)`,
  );
}

function mediaUrl(media) {
  if (typeof media === "string") return media;
  if (media && typeof media === "object") {
    return media.src || media.url || media.image || null;
  }
  return null;
}

async function upsertTripMedia(connection, tripType, trips) {
  const rows = [];
  for (const [index, trip] of trips.entries()) {
    const tripId = recordId(trip, tripType, index);
    const mediaItems = [];
    if (trip.image) {
      mediaItems.push({
        role: "cover",
        position: 0,
        mediaType: trip.mediaType || "image",
        media: trip.image,
      });
    }
    if (Array.isArray(trip.gallery)) {
      trip.gallery.forEach((media, index) => {
        mediaItems.push({
          role: "gallery",
          position: index,
          mediaType: media?.mediaType || "image",
          media,
        });
      });
    }
    for (const item of mediaItems) {
      const migrationKey = createHash("sha256")
        .update(`${tripType}\0${tripId}\0${item.role}\0${item.position}`)
        .digest("hex");
      rows.push([
        migrationKey,
        tripType,
        tripId,
        item.role,
        item.mediaType,
        mediaUrl(item.media),
        item.media && typeof item.media === "object" ? item.media.alt || null : null,
        item.position,
        jsonValue(item.media),
      ]);
    }
  }
  return executeBulkRows(
    connection,
    `INSERT INTO trip_media (
      migration_key, trip_type, trip_id, media_role, media_type, media_url,
      alt_text, sort_order, media_json
    )`,
    rows,
    ` ON DUPLICATE KEY UPDATE media_type = VALUES(media_type),
      media_url = VALUES(media_url), alt_text = VALUES(alt_text),
      sort_order = VALUES(sort_order), media_json = VALUES(media_json)`,
  );
}

async function upsertSiteContent(connection, content) {
  if (!content.siteContent || typeof content.siteContent !== "object" || Array.isArray(content.siteContent)) {
    throw new Error('application_content field "siteContent" must be an object.');
  }
  const contentRows = Object.entries(content.siteContent)
    .map(([contentKey, value]) => [contentKey, jsonValue(value)]);
  const rows = await executeBulkRows(
    connection,
    "INSERT INTO site_content (content_key, content_json)",
    contentRows,
    " ON DUPLICATE KEY UPDATE content_json = VALUES(content_json)",
  );

  const slides = [];
  const collectSlides = (value, pageKey) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach((child, index) => collectSlides(child, `${pageKey}[${index}]`));
      return;
    }
    if (Array.isArray(value.slides)) {
      value.slides.forEach((slide, index) => {
        if (slide && typeof slide === "object" && !Array.isArray(slide)) {
          slides.push({ pageKey, slide, position: index });
        }
      });
      if (
        value.hero &&
        typeof value.hero === "object" &&
        !Array.isArray(value.hero) &&
        !value.slides.some((slide) => JSON.stringify(slide) === JSON.stringify(value.hero))
      ) {
        slides.push({ pageKey, slide: value.hero, position: 0, slideIdPrefix: "hero-" });
      }
    } else if (value.hero && typeof value.hero === "object" && !Array.isArray(value.hero)) {
      slides.push({ pageKey, slide: value.hero, position: 0 });
    }
    for (const [key, child] of Object.entries(value)) {
      if (key !== "slides" && key !== "hero") collectSlides(child, `${pageKey}.${key}`);
    }
  };
  for (const [contentKey, value] of Object.entries(content.siteContent)) {
    collectSlides(value, contentKey);
  }

  const slideRows = [];
  for (const { pageKey, slide, position, slideIdPrefix = "" } of slides) {
    const slideId = `${slideIdPrefix}${typeof slide.id === "string" && slide.id.trim()
      ? slide.id.trim()
      : slideIdPrefix ? "hero" : `slide-${position + 1}`}`;
    slideRows.push([pageKey, slideId, position, slide.mediaType || null, mediaUrl(slide), jsonValue(slide)]);
  }
  await executeBulkRows(
    connection,
    `INSERT INTO hero_slides (
      page_key, slide_id, position, media_type, media_url, slide_json
    )`,
    slideRows,
    ` ON DUPLICATE KEY UPDATE position = VALUES(position),
      media_type = VALUES(media_type), media_url = VALUES(media_url),
      slide_json = VALUES(slide_json)`,
  );
  return { siteContentRows: rows, heroSlideRows: slides.length };
}

async function seedReferenceData(connection, referenceData) {
  if (!referenceData) return 0;
  if (!Array.isArray(referenceData.states) ||
      !referenceData.attractions ||
      typeof referenceData.attractions !== "object" ||
      Array.isArray(referenceData.attractions)) {
    throw new Error("Reference data must include a states array and an attractions object.");
  }
  let inserted = 0;
  for (const [key, value] of Object.entries(referenceContentKeys)) {
    const [result] = await connection.execute(
      "INSERT IGNORE INTO site_content (content_key, content_json) VALUES (?, ?)",
      [value, jsonValue(key === "states" ? referenceData.states : referenceData.attractions)],
    );
    inserted += result.affectedRows;
  }
  return inserted;
}

export async function seedMissingTiDBContent(siteContent, packageDefaults = []) {
  if (!pool || !isConfigured) {
    throw new Error("TiDB must be initialized before seeding site content.");
  }
  if (!siteContent || typeof siteContent !== "object" || Array.isArray(siteContent)) {
    throw new Error("Site content seed must be an object.");
  }
  if (!Array.isArray(packageDefaults)) {
    throw new Error("Package defaults must be an array.");
  }

  const connection = await pool.getConnection();
  let siteContentRows = 0;
  let packageLinksSeeded = 0;
  try {
    await connection.beginTransaction();
    for (const key of ["branding", "presentation"]) {
      const value = siteContent[key];
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`Site content seed "${key}" must be an object.`);
      }
      const [rows] = await connection.execute(
        "SELECT content_json FROM site_content WHERE content_key = ?",
        [key],
      );
      if (!rows.length) {
        const [result] = await connection.execute(
          "INSERT IGNORE INTO site_content (content_key, content_json) VALUES (?, ?)",
          [key, jsonValue(value)],
        );
        siteContentRows += result.affectedRows;
        continue;
      }
      const saved = parseJson(rows[0].content_json);
      const merged = mergeMissingDefaults(value, saved);
      if (!isDeepStrictEqual(merged, saved)) {
        await connection.execute(
          "UPDATE site_content SET content_json = ? WHERE content_key = ?",
          [jsonValue(merged), key],
        );
        siteContentRows += 1;
      }
    }

    for (const item of packageDefaults) {
      if (typeof item?.id !== "string" || typeof item.href !== "string" || !item.href) continue;
      const [rows] = await connection.execute(
        "SELECT record_json FROM packages WHERE id = ?",
        [item.id],
      );
      if (!rows.length) continue;
      const record = parseJson(rows[0].record_json);
      if (!record || typeof record !== "object" || Array.isArray(record)) {
        throw new Error(`Relational package "${item.id}" is missing its full JSON payload.`);
      }
      if (record.href !== undefined && record.href !== null) continue;
      await connection.execute(
        "UPDATE packages SET record_json = ? WHERE id = ?",
        [jsonValue({ ...record, href: item.href }), item.id],
      );
      packageLinksSeeded += 1;
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  return { siteContentRows, packageLinksSeeded };
}

export async function migrateTiDBContentToRelational(referenceData) {
  if (!pool || !isConfigured) {
    throw new Error("TiDB must be initialized before running the relational migration.");
  }
  await ensureRelationalSchema();

  const tableNames = [
    "destinations", "pilgrimages", "packages", "regions", "seasons",
    "trip_prices", "trip_media", "leads", "site_content", "hero_slides",
  ];
  const verifiedCounts = {};
  for (const tableName of tableNames) {
    const [rows] = await pool.query(`SELECT COUNT(*) AS count FROM ${tableName}`);
    verifiedCounts[tableName] = Number(rows[0].count);
  }
  const contentTableNames = tableNames.filter((tableName) => tableName !== "leads");
  if (contentTableNames.some((tableName) => verifiedCounts[tableName] > 0)) {
    let referenceCatalogsSeeded = 0;
    if (referenceData) {
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        referenceCatalogsSeeded = await seedReferenceData(connection, referenceData);
        await connection.commit();
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    }
    return {
      migrationSkipped: true,
      reason: "Relational content already exists; the application_content backup was not reapplied.",
      verifiedCounts,
      referenceCatalogsSeeded,
      sourceContentUnchanged: true,
    };
  }

  const [sourceRows] = await pool.execute(
    "SELECT content_json FROM application_content WHERE id = 1",
  );
  if (!sourceRows.length) {
    throw new Error("No application_content row exists to migrate; source data was not modified.");
  }
  const source = typeof sourceRows[0].content_json === "string"
    ? JSON.parse(sourceRows[0].content_json)
    : sourceRows[0].content_json;
  const [sourceChecksumBefore] = await pool.execute(
    "SELECT SHA2(CAST(content_json AS CHAR), 256) AS checksum FROM application_content WHERE id = 1",
  );
  for (const key of ["destinations", "pilgrimages", "packages", "regions", "seasons"]) {
    assertRecordArray(source, key);
  }

  const connection = await pool.getConnection();
  let summary;
  try {
    await connection.beginTransaction();
    const destinations = await upsertRecords(connection, "destinations", source.destinations, "destinations");
    const pilgrimages = await upsertRecords(connection, "pilgrimages", source.pilgrimages, "pilgrimages");
    const packages = await upsertRecords(connection, "packages", source.packages, "packages");
    const regions = await upsertRecords(connection, "regions", source.regions, "regions");
    const seasons = await upsertRecords(connection, "seasons", source.seasons, "seasons");
    const tripPriceRows = (await upsertTripPrices(connection, "destination", source.destinations))
      + (await upsertTripPrices(connection, "pilgrimage", source.pilgrimages))
      + (await upsertTripPrices(connection, "package", source.packages));
    const tripMediaRows = (await upsertTripMedia(connection, "destination", source.destinations))
      + (await upsertTripMedia(connection, "pilgrimage", source.pilgrimages))
      + (await upsertTripMedia(connection, "package", source.packages));
    const { siteContentRows, heroSlideRows } = await upsertSiteContent(connection, source);
    const referenceCatalogsSeeded = await seedReferenceData(connection, referenceData);
    await connection.commit();
    summary = {
      destinations,
      pilgrimages,
      packages,
      regions,
      seasons,
      tripPriceRows,
      tripMediaRows,
      siteContentRows,
      heroSlideRows,
      referenceCatalogsSeeded,
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }

  const [sourceChecksumAfter] = await pool.execute(
    "SELECT SHA2(CAST(content_json AS CHAR), 256) AS checksum FROM application_content WHERE id = 1",
  );
  if (sourceChecksumBefore[0].checksum !== sourceChecksumAfter[0].checksum) {
    throw new Error("application_content changed during migration; verify its stored data.");
  }

  for (const tableName of tableNames) {
    const [rows] = await pool.query(`SELECT COUNT(*) AS count FROM ${tableName}`);
    verifiedCounts[tableName] = Number(rows[0].count);
  }
  return { ...summary, verifiedCounts, sourceContentUnchanged: true };
}

function parseJson(value) {
  if (typeof value !== "string") return value;
  const firstCharacter = value.trimStart()[0];
  if (!["{", "[", "\"", "t", "f", "n", "-", ..."0123456789"].includes(firstCharacter)) {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch (error) {
    if (error instanceof SyntaxError) return value;
    throw error;
  }
}

function sqlPriceValue(row) {
  const price = parseJson(row.price_json);
  return price && Object.prototype.hasOwnProperty.call(price, "amount")
    ? price.amount
    : row.base_price === null || row.base_price === undefined
      ? null
      : Number(row.base_price);
}

function applyTripRelations(trips, tripType, prices, media) {
  const tripsById = new Map(trips.map((trip) => [String(trip.id), trip]));
  for (const row of prices) {
    const trip = tripsById.get(String(row.trip_id));
    if (!trip) continue;
    const basis = row.price_basis;
    if (basis === "group" || basis === "trip_type") {
      const property = basis === "group" ? "groupPrices" : "tripTypePrices";
      const discountProperty = basis === "group" ? "groupPriceDiscounts" : "tripTypePriceDiscounts";
      const price = sqlPriceValue(row);
      trip[property] = { ...(trip[property] || {}), [row.option_key]: price };
      trip[discountProperty] = {
        ...(trip[discountProperty] || {}),
        [row.option_key]: Number(row.discount_percent) || 0,
      };
    } else if (basis === "legacy") {
      const price = sqlPriceValue(row);
      if (price !== null && price !== undefined) trip.price = price;
    }
  }

  const galleries = new Map();
  for (const row of media) {
    const trip = tripsById.get(String(row.trip_id));
    if (!trip) continue;
    const storedMedia = parseJson(row.media_json);
    const item = storedMedia ?? row.media_url;
    if (row.media_role === "cover") {
      trip.image = item;
    } else if (row.media_role === "gallery") {
      const key = String(row.trip_id);
      if (!galleries.has(key)) galleries.set(key, []);
      galleries.get(key).push({ position: Number(row.sort_order), item });
    }
  }
  for (const trip of trips) {
    const gallery = galleries.get(String(trip.id));
    if (gallery) trip.gallery = gallery.sort((left, right) => left.position - right.position).map(({ item }) => item);
  }
}

function pagePathParts(pageKey) {
  return [...pageKey.matchAll(/([^.[\]]+)|\[(\d+)\]/g)].map((match) => (
    match[2] === undefined ? match[1] : Number(match[2])
  ));
}

function setNestedValue(root, parts, property, value) {
  let target = root;
  for (const part of parts) {
    if (!target || typeof target !== "object") return;
    target = target[part];
  }
  if (target && typeof target === "object") target[property] = value;
}

function applyHeroSlides(siteContent, slides) {
  const grouped = new Map();
  for (const row of slides) {
    if (!grouped.has(row.page_key)) grouped.set(row.page_key, []);
    grouped.get(row.page_key).push(row);
  }
  for (const [pageKey, rows] of grouped) {
    const parts = pagePathParts(pageKey);
    const page = parts.reduce((value, part) => value?.[part], siteContent);
    if (!page || typeof page !== "object") continue;
    const orderedSlides = rows
      .filter((row) => !String(row.slide_id).startsWith("hero-"))
      .sort((left, right) => Number(left.position) - Number(right.position))
      .map((row) => parseJson(row.slide_json));
    const distinctHero = rows.find((row) => String(row.slide_id).startsWith("hero-"));
    if (Array.isArray(page.slides)) page.slides = orderedSlides;
    if (distinctHero) page.hero = parseJson(distinctHero.slide_json);
    else if (!Array.isArray(page.slides)) {
      const hero = rows.find((row) => !String(row.slide_id).startsWith("hero-"));
      if (hero) page.hero = parseJson(hero.slide_json);
    }
  }
}

export async function loadTiDBRelationalContent() {
  if (!pool || !isConfigured) {
    throw new Error("TiDB must be initialized before reading relational content.");
  }
  const collectionTables = ["destinations", "pilgrimages", "packages", "regions", "seasons"];
  const [collectionEntries, [priceRows], [mediaRows], [siteRows], [slideRows]] = await Promise.all([
    Promise.all(collectionTables.map(async (table) => {
      const orderBy = table === "packages" ? "sort_order, id" : "id";
      const [rows] = await pool.query(
        `SELECT id, record_json FROM ${table} ORDER BY ${orderBy}`,
      );
      return [table, rows.map((row) => {
        const record = parseJson(row.record_json);
        if (!record || typeof record !== "object" || Array.isArray(record)) {
          throw new Error(`Relational ${table} record "${row.id}" is missing its full JSON payload.`);
        }
        return record;
      })];
    })),
    pool.query(
      `SELECT trip_type, trip_id, option_key, price_basis, base_price, discount_percent, price_json
       FROM trip_prices`,
    ),
    pool.query(
      `SELECT trip_type, trip_id, media_role, media_type, media_url, sort_order, media_json
       FROM trip_media`,
    ),
    pool.execute(
      "SELECT content_key, content_json FROM site_content WHERE content_key NOT IN (?, ?) ORDER BY content_key",
      [referenceContentKeys.states, referenceContentKeys.attractions],
    ),
    pool.query(
      `SELECT page_key, slide_id, position, slide_json FROM hero_slides ORDER BY page_key, position`,
    ),
  ]);
  const result = Object.fromEntries(collectionEntries);
  const pricesByType = new Map();
  for (const row of priceRows) {
    if (!pricesByType.has(row.trip_type)) pricesByType.set(row.trip_type, []);
    pricesByType.get(row.trip_type).push(row);
  }
  const mediaByType = new Map();
  for (const row of mediaRows) {
    if (!mediaByType.has(row.trip_type)) mediaByType.set(row.trip_type, []);
    mediaByType.get(row.trip_type).push(row);
  }
  for (const tripType of ["destination", "pilgrimage", "package"]) {
    const collection = tripType === "destination"
      ? result.destinations
      : tripType === "pilgrimage"
        ? result.pilgrimages
        : result.packages;
    applyTripRelations(
      collection,
      tripType,
      pricesByType.get(tripType) || [],
      mediaByType.get(tripType) || [],
    );
  }

  result.siteContent = Object.fromEntries(siteRows.map((row) => [row.content_key, parseJson(row.content_json)]));
  applyHeroSlides(result.siteContent, slideRows);
  return result;
}

export async function loadTiDBReferenceData() {
  if (!pool || !isConfigured) {
    throw new Error("TiDB must be initialized before reading reference data.");
  }
  const [rows] = await pool.execute(
    "SELECT content_key, content_json FROM site_content WHERE content_key IN (?, ?)",
    [referenceContentKeys.states, referenceContentKeys.attractions],
  );
  const values = new Map(rows.map((row) => [row.content_key, parseJson(row.content_json)]));
  const states = values.get(referenceContentKeys.states);
  const attractions = values.get(referenceContentKeys.attractions);
  if (!Array.isArray(states) || !attractions || typeof attractions !== "object" || Array.isArray(attractions)) {
    throw new Error("Relational state and attraction catalogs are missing. Run node backend/migrateRelational.js.");
  }
  return { states, attractions };
}

export async function persistTiDBRelationalContent(databasePool, content, auditActor = "Admin") {
  const connection = await databasePool.getConnection();
  try {
    await connection.beginTransaction();
    const savedAt = new Date();
    const actor = String(auditActor || "Admin").trim().slice(0, 120) || "Admin";
    const previousDestinationRows = await loadTripAuditRows(connection, "destinations");
    const previousPilgrimageRows = await loadTripAuditRows(connection, "pilgrimages");
    const destinationAudit = createTripAuditMap(
      assertRecordArray(content, "destinations"),
      previousDestinationRows,
      actor,
      savedAt,
    );
    const pilgrimageAudit = createTripAuditMap(
      assertRecordArray(content, "pilgrimages"),
      previousPilgrimageRows,
      actor,
      savedAt,
    );
    for (const table of [
      "destinations", "pilgrimages", "packages", "regions", "seasons",
      "trip_prices", "trip_media", "site_content", "hero_slides",
    ]) {
      if (table === "site_content") {
        await connection.execute(
          "DELETE FROM site_content WHERE content_key NOT IN (?, ?)",
          [referenceContentKeys.states, referenceContentKeys.attractions],
        );
      } else {
        await connection.query(`DELETE FROM ${table}`);
      }
    }
    await upsertRecords(
      connection,
      "destinations",
      assertRecordArray(content, "destinations"),
      "destinations",
      destinationAudit,
    );
    await upsertRecords(
      connection,
      "pilgrimages",
      assertRecordArray(content, "pilgrimages"),
      "pilgrimages",
      pilgrimageAudit,
    );
    await upsertRecords(connection, "packages", assertRecordArray(content, "packages"), "packages");
    await upsertRecords(connection, "regions", assertRecordArray(content, "regions"), "regions");
    await upsertRecords(connection, "seasons", assertRecordArray(content, "seasons"), "seasons");
    await upsertTripPrices(connection, "destination", content.destinations);
    await upsertTripPrices(connection, "pilgrimage", content.pilgrimages);
    await upsertTripPrices(connection, "package", content.packages);
    await upsertTripMedia(connection, "destination", content.destinations);
    await upsertTripMedia(connection, "pilgrimage", content.pilgrimages);
    await upsertTripMedia(connection, "package", content.packages);
    await upsertSiteContent(connection, content);
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function saveTiDBRelationalContent(content, auditActor) {
  if (!pool || !isConfigured) {
    throw new Error("TiDB must be initialized before saving relational content.");
  }
  await persistTiDBRelationalContent(pool, content, auditActor);
  return content;
}

export async function persistTiDBMedia(databasePool, media) {
  if (!Buffer.isBuffer(media?.fileData)) {
    throw new TypeError("TiDB media data must be a Buffer.");
  }
  const connection = await databasePool.getConnection();
  let transactionStarted = false;
  try {
    await connection.beginTransaction();
    transactionStarted = true;
    await connection.execute(
      `INSERT INTO media_assets (
        media_id, url_key, file_name, content_type, media_type, byte_length, sha256
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        media.mediaId,
        media.urlKey,
        media.fileName,
        media.contentType,
        media.mediaType,
        media.byteLength,
        media.sha256,
      ],
    );
    await connection.execute(
      "INSERT INTO media_asset_blobs (media_id, file_data) VALUES (?, ?)",
      [media.mediaId, media.fileData],
    );
    await connection.commit();
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function initiateTiDBMediaUpload(upload) {
  const database = requireTiDBPool("initializing a chunked media upload");
  await database.execute(
    `INSERT INTO media_upload_sessions (
      upload_id, media_id, url_key, file_name, content_type, media_type,
      byte_length, chunk_size, chunk_count, expected_sha256, status, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploading', ?)`,
    [
      upload.uploadId,
      upload.mediaId,
      upload.urlKey,
      upload.fileName,
      upload.contentType,
      upload.mediaType,
      upload.byteLength,
      upload.chunkSize,
      upload.chunkCount,
      upload.expectedSha256,
      upload.expiresAt,
    ],
  );
  return true;
}

export async function cleanupAbandonedTiDBMediaUploads() {
  const database = requireTiDBPool("cleaning abandoned media uploads");
  const [expired] = await database.execute(
    `SELECT upload_id FROM media_upload_sessions
     WHERE (status = 'uploading' AND expires_at < UTC_TIMESTAMP(3))
        OR (status = 'completed' AND updated_at < UTC_TIMESTAMP(3) - INTERVAL 24 HOUR)
        OR status = 'cancelled'`,
  );
  if (!expired.length) return 0;
  const connection = await database.getConnection();
  try {
    await connection.beginTransaction();
    let cleaned = 0;
    for (const row of expired) {
      await connection.execute("DELETE FROM media_upload_chunks WHERE upload_id = ?", [row.upload_id]);
      const [result] = await connection.execute("DELETE FROM media_upload_sessions WHERE upload_id = ?", [row.upload_id]);
      cleaned += result.affectedRows;
    }
    await connection.commit();
    return cleaned;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function storeTiDBMediaUploadChunk(chunk) {
  const database = requireTiDBPool("storing a media upload chunk");
  const connection = await database.getConnection();
  try {
    await connection.beginTransaction();
    const [sessions] = await connection.execute(
      `SELECT status, byte_length, chunk_size, chunk_count, received_bytes, received_chunks, expires_at
       FROM media_upload_sessions
       WHERE upload_id = ? FOR UPDATE`,
      [chunk.uploadId],
    );
    if (!sessions.length) {
      await connection.rollback();
      return { status: "missing" };
    }
    const session = sessions[0];
    if (session.status === "completed") {
      await connection.rollback();
      return { status: "completed" };
    }
    const expiresAt = session.expires_at instanceof Date
      ? session.expires_at.getTime()
      : Date.parse(String(session.expires_at));
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      await connection.rollback();
      return { status: "missing" };
    }
    if (session.status !== "uploading") {
      await connection.rollback();
      return { status: "missing" };
    }
    if (chunk.chunkIndex < 0 || chunk.chunkIndex >= Number(session.chunk_count)) {
      await connection.rollback();
      return { status: "invalid" };
    }
    const expectedSize = chunk.chunkIndex === Number(session.chunk_count) - 1
      ? Number(session.byte_length) - Number(session.chunk_size) * chunk.chunkIndex
      : Number(session.chunk_size);
    if (chunk.chunkSize !== expectedSize || chunk.chunkSize > Number(session.chunk_size)) {
      await connection.rollback();
      return { status: "invalid" };
    }
    const [existing] = await connection.execute(
      `SELECT chunk_size, chunk_sha256
       FROM media_upload_chunks
       WHERE upload_id = ? AND chunk_index = ? LIMIT 1`,
      [chunk.uploadId, chunk.chunkIndex],
    );
    if (existing.length) {
    if (Number(existing[0].chunk_size) !== chunk.chunkSize || existing[0].chunk_sha256 !== chunk.chunkSha256) {
        await connection.rollback();
        return { status: "conflict" };
      }
      await connection.commit();
      return { status: "duplicate" };
    }
    await connection.execute(
      `INSERT INTO media_upload_chunks (
        upload_id, chunk_index, chunk_size, chunk_sha256, chunk_data
      ) VALUES (?, ?, ?, ?, ?)`,
      [chunk.uploadId, chunk.chunkIndex, chunk.chunkSize, chunk.chunkSha256, chunk.chunkData],
    );
    await connection.execute(
      `UPDATE media_upload_sessions
       SET received_bytes = received_bytes + ?, received_chunks = received_chunks + 1
       WHERE upload_id = ?`,
      [chunk.chunkSize, chunk.uploadId],
    );
    await connection.commit();
    return { status: "stored" };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function completeTiDBMediaUpload(uploadId, submittedSha256) {
  const database = requireTiDBPool("completing a chunked media upload");
  const connection = await database.getConnection();
  try {
    await connection.beginTransaction();
    const [sessions] = await connection.execute(
      `SELECT *
       FROM media_upload_sessions
       WHERE upload_id = ? FOR UPDATE`,
      [uploadId],
    );
    if (!sessions.length) {
      await connection.rollback();
      return { status: "missing" };
    }
    const session = sessions[0];
    if (session.status === "completed") {
      await connection.commit();
      return {
        status: "completed",
        response: { url: session.result_url, mimeType: session.content_type },
      };
    }
    const expiresAt = session.expires_at instanceof Date
      ? session.expires_at.getTime()
      : Date.parse(String(session.expires_at));
    if (session.status !== "uploading" || Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
      await connection.rollback();
      return { status: "missing" };
    }
    if (Number(session.received_chunks) !== Number(session.chunk_count) ||
        Number(session.received_bytes) !== Number(session.byte_length)) {
      await connection.rollback();
      return { status: "incomplete" };
    }
    const [chunks] = await connection.execute(
      `SELECT chunk_index, chunk_size, chunk_sha256, chunk_data
       FROM media_upload_chunks
       WHERE upload_id = ?
       ORDER BY chunk_index`,
      [uploadId],
    );
    if (chunks.length !== Number(session.chunk_count)) {
      await connection.rollback();
      return { status: "incomplete" };
    }
    const buffers = [];
    let byteLength = 0;
    for (const chunk of chunks) {
      const chunkData = Buffer.isBuffer(chunk.chunk_data) ? chunk.chunk_data : Buffer.from(chunk.chunk_data);
      if (chunkData.length !== Number(chunk.chunk_size) ||
          createHash("sha256").update(chunkData).digest("hex") !== chunk.chunk_sha256) {
        await connection.rollback();
        return { status: "checksum" };
      }
      byteLength += chunkData.length;
      buffers.push(chunkData);
    }
    const fileData = Buffer.concat(buffers, byteLength);
    if (fileData.length !== Number(session.byte_length)) {
      await connection.rollback();
      return { status: "checksum" };
    }
    const fileSha256 = createHash("sha256").update(fileData).digest("hex");
    if (fileSha256 !== submittedSha256 ||
        (session.expected_sha256 && session.expected_sha256 !== submittedSha256)) {
      await connection.rollback();
      return { status: "checksum" };
    }
    if (!isValidMediaSignature(session.content_type, fileData)) {
      await connection.rollback();
      return { status: "signature" };
    }
    const media = {
      mediaId: session.media_id,
      urlKey: session.url_key,
      fileName: session.file_name,
      contentType: session.content_type,
      mediaType: session.media_type,
      byteLength: fileData.length,
      sha256: fileSha256,
      fileData,
    };
    try {
      await connection.execute(
        `INSERT INTO media_assets (
          media_id, url_key, file_name, content_type, media_type, byte_length, sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [media.mediaId, media.urlKey, media.fileName, media.contentType, media.mediaType, media.byteLength, media.sha256],
      );
      await connection.execute(
        "INSERT INTO media_asset_blobs (media_id, file_data) VALUES (?, ?)",
        [media.mediaId, media.fileData],
      );
      await connection.execute(
        `UPDATE media_upload_sessions
         SET status = 'completed', result_url = ?
         WHERE upload_id = ?`,
        [`/uploads/${media.urlKey}`, uploadId],
      );
      await connection.execute("DELETE FROM media_upload_chunks WHERE upload_id = ?", [uploadId]);
      await connection.commit();
      return {
        status: "completed",
        response: { url: `/uploads/${media.urlKey}`, mimeType: media.contentType },
      };
    } catch (error) {
      await connection.rollback();
      if (error.code === "ER_DUP_ENTRY") return { status: "conflict" };
      throw error;
    }
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function cancelTiDBMediaUpload(uploadId) {
  const database = requireTiDBPool("cancelling a chunked media upload");
  const connection = await database.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute("DELETE FROM media_upload_chunks WHERE upload_id = ?", [uploadId]);
    await connection.execute(
      "UPDATE media_upload_sessions SET status = 'cancelled' WHERE upload_id = ?",
      [uploadId],
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function readTiDBMediaMetadataByUrlKey(databasePool, urlKey) {
  const [rows] = await databasePool.execute(
    `SELECT media_id, url_key, file_name, content_type, media_type, byte_length, sha256
     FROM media_assets
     WHERE url_key = ?
     LIMIT 1`,
    [urlKey],
  );
  if (!rows.length) return null;
  return {
    mediaId: rows[0].media_id,
    urlKey: rows[0].url_key,
    fileName: rows[0].file_name,
    contentType: rows[0].content_type,
    mediaType: rows[0].media_type,
    byteLength: rows[0].byte_length,
    sha256: rows[0].sha256,
  };
}

export async function readTiDBMediaChunkById(databasePool, mediaId, offset, length) {
  if (!Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(length) || length <= 0 ||
      typeof mediaId !== "string" || !mediaId) {
    throw new TypeError("TiDB media chunk parameters are invalid.");
  }
  const [rows] = await databasePool.execute(
    `SELECT SUBSTRING(file_data, ?, ?) AS file_data FROM media_asset_blobs
     WHERE media_id = ?
     LIMIT 1`,
    [offset + 1, length, mediaId],
  );
  if (!rows.length || !Buffer.isBuffer(rows[0].file_data)) {
    const error = new Error("TiDB media BLOB is missing or invalid.");
    error.code = "MEDIA_BLOB_NOT_FOUND";
    throw error;
  }
  return rows[0].file_data;
}

export async function saveTiDBMedia(media) {
  return persistTiDBMedia(requireTiDBPool("saving media"), media);
}

export async function getTiDBMediaMetadataByUrlKey(urlKey) {
  return readTiDBMediaMetadataByUrlKey(requireTiDBPool("reading media metadata"), urlKey);
}

export async function getTiDBMediaChunkById(mediaId, offset, length) {
  return readTiDBMediaChunkById(requireTiDBPool("reading media data"), mediaId, offset, length);
}

export async function countTiDBMediaByUrlKeys(urlKeys) {
  if (!Array.isArray(urlKeys) || urlKeys.some((key) => typeof key !== "string" || !key)) {
    throw new TypeError("Media URL keys must be a non-empty string array.");
  }
  if (!urlKeys.length) return 0;
  const placeholders = urlKeys.map(() => "?").join(", ");
  const [rows] = await requireTiDBPool("counting media records").execute(
    `SELECT COUNT(DISTINCT url_key) AS count FROM media_assets
     WHERE url_key IN (${placeholders})`,
    urlKeys,
  );
  return Number(rows[0].count);
}

export async function listTiDBMediaReferenceSources() {
  if (!pool || !isConfigured) {
    throw new Error("TiDB must be initialized before reading media references.");
  }
  const sources = [];
  for (const table of ["destinations", "pilgrimages", "packages"]) {
    const [rows] = await pool.query(`SELECT id, record_json FROM ${table}`);
    for (const row of rows) {
      sources.push({ source: `${table}:${row.id}`, value: parseJson(row.record_json) });
    }
  }
  const [tripMediaRows] = await pool.query(
    "SELECT trip_type, trip_id, media_url, media_json FROM trip_media",
  );
  for (const row of tripMediaRows) {
    sources.push({
      source: `trip_media:${row.trip_type}:${row.trip_id}`,
      value: { mediaUrl: row.media_url, media: parseJson(row.media_json) },
    });
  }
  const [siteRows] = await pool.execute(
    "SELECT content_key, content_json FROM site_content",
  );
  for (const row of siteRows) {
    sources.push({ source: `site_content:${row.content_key}`, value: parseJson(row.content_json) });
  }
  const [slideRows] = await pool.query(
    "SELECT page_key, slide_id, slide_json FROM hero_slides",
  );
  for (const row of slideRows) {
    sources.push({
      source: `hero_slides:${row.page_key}:${row.slide_id}`,
      value: parseJson(row.slide_json),
    });
  }
  const [applicationRows] = await pool.query(
    "SELECT id, content_json FROM application_content",
  );
  for (const row of applicationRows) {
    sources.push({ source: `application_content:${row.id}`, value: parseJson(row.content_json) });
  }
  return sources;
}

export async function saveTiDBLead(lead) {
  if (!pool || !isConfigured) {
    throw new Error("TiDB must be initialized before saving an enquiry.");
  }
  const travelDate = /^\d{4}-\d{2}-\d{2}$/.test(lead.travelDate) ? lead.travelDate : null;
  await pool.execute(
    `INSERT INTO leads (
       id, name, phone, destination, travel_date, travelers, delivery_method,
       custom_fields, delivery_status, admin_email_status, customer_email_status, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?, ?)`,
    [
      lead.id,
      lead.name,
      lead.phone || null,
      lead.destination || null,
      travelDate,
      lead.travelers,
      lead.deliveryMethod,
      JSON.stringify(lead.customFields),
      lead.adminEmailStatus || "pending",
      lead.customerEmailStatus || "not_applicable",
      new Date(lead.createdAt),
    ],
  );
}

export async function findRecentTiDBLead(lead, windowMs) {
  if (!pool || !isConfigured) {
    throw new Error("TiDB must be initialized before searching leads.");
  }
  if (!lead.phone || !lead.name || !lead.destination) return null;

  const travelDate = /^\d{4}-\d{2}-\d{2}$/.test(lead.travelDate) ? lead.travelDate : null;
  const [rows] = await pool.execute(
    `SELECT id FROM leads
     WHERE phone = ? AND LOWER(name) = LOWER(?) AND LOWER(destination) = LOWER(?)
       AND travel_date <=> ? AND created_at >= ?
     ORDER BY created_at DESC LIMIT 1`,
    [
      lead.phone,
      lead.name,
      lead.destination,
      travelDate,
      new Date(Date.now() - windowMs),
    ],
  );
  return rows[0] || null;
}

async function cleanExpiredRateLimits(now) {
  if (now - lastRateLimitCleanupAt < 60_000) return;
  await pool.execute("DELETE FROM request_limits WHERE expires_at <= ?", [new Date(now)]);
  lastRateLimitCleanupAt = now;
}

async function updateTiDBRateLimit(scope, keyHash, maximum, windowMs, lockoutMs = 0) {
  if (!pool || !isConfigured) {
    throw new Error("TiDB must be initialized before updating rate limits.");
  }
  if (!/^[\da-f]{64}$/i.test(keyHash) || !Number.isInteger(maximum) || maximum < 1 || windowMs < 1) {
    throw new Error("Invalid rate limit parameters.");
  }

  const nowMs = Date.now();
  await cleanExpiredRateLimits(nowMs);
  const now = new Date(nowMs);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute(
      `INSERT IGNORE INTO request_limits
       (scope, key_hash, window_started_at, attempt_count, blocked_until, expires_at)
       VALUES (?, ?, ?, 0, NULL, ?)`,
      [scope, keyHash, now, new Date(nowMs + windowMs)],
    );
    const [rows] = await connection.execute(
      `SELECT window_started_at, attempt_count, blocked_until
       FROM request_limits WHERE scope = ? AND key_hash = ? FOR UPDATE`,
      [scope, keyHash],
    );
    const row = rows[0];
    if (!row) throw new Error("Rate limit state could not be loaded.");

    const previousWindowStart = new Date(row.window_started_at).getTime();
    const previousBlock = row.blocked_until ? new Date(row.blocked_until).getTime() : 0;
    if (previousBlock > nowMs) {
      await connection.commit();
      return { allowed: false, blocked: true };
    }

    const expired = previousWindowStart + windowMs <= nowMs || (previousBlock > 0 && previousBlock <= nowMs);
    const windowStartedAt = expired ? nowMs : previousWindowStart;
    let attemptCount = expired ? 0 : Number(row.attempt_count);
    let blockedUntil = null;
    let allowed = true;

    if (lockoutMs > 0) {
      attemptCount += 1;
      if (attemptCount >= maximum) blockedUntil = new Date(nowMs + lockoutMs);
    } else if (attemptCount >= maximum) {
      blockedUntil = new Date(windowStartedAt + windowMs);
      allowed = false;
    } else {
      attemptCount += 1;
    }

    const expiresAt = blockedUntil || new Date(windowStartedAt + windowMs);
    await connection.execute(
      `UPDATE request_limits
       SET window_started_at = ?, attempt_count = ?, blocked_until = ?, expires_at = ?
       WHERE scope = ? AND key_hash = ?`,
      [new Date(windowStartedAt), attemptCount, blockedUntil, expiresAt, scope, keyHash],
    );
    await connection.commit();
    return { allowed, blocked: !allowed || Boolean(blockedUntil) };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function isTiDBAdminLoginLocked(keyHash) {
  if (!pool || !isConfigured) {
    throw new Error("TiDB must be initialized before checking login lockout.");
  }
  const now = Date.now();
  await cleanExpiredRateLimits(now);
  const [rows] = await pool.execute(
    `SELECT blocked_until FROM request_limits
     WHERE scope = ? AND key_hash = ? AND expires_at > ?`,
    ["admin-login", keyHash, new Date(now)],
  );
  return Boolean(rows[0]?.blocked_until && new Date(rows[0].blocked_until).getTime() > now);
}

export async function recordTiDBAdminLoginFailure(keyHash, maximum, windowMs) {
  return updateTiDBRateLimit("admin-login", keyHash, maximum, windowMs, windowMs);
}

export async function consumeTiDBRateLimit(scope, keyHash, maximum, windowMs) {
  if (!["lead-submit", "admin-password-reset", "admin-password-reset-confirm"].includes(scope)) {
    throw new Error("Unsupported rate limit scope.");
  }
  const result = await updateTiDBRateLimit(scope, keyHash, maximum, windowMs);
  return result.allowed;
}

export async function clearTiDBRateLimit(scope, keyHash) {
  if (!pool || !isConfigured) {
    throw new Error("TiDB must be initialized before clearing rate limits.");
  }
  if (![
    "admin-login",
    "lead-submit",
    "admin-password-reset",
    "admin-password-reset-confirm",
  ].includes(scope) || !/^[\da-f]{64}$/i.test(keyHash)) {
    throw new Error("Invalid rate limit key.");
  }
  await pool.execute("DELETE FROM request_limits WHERE scope = ? AND key_hash = ?", [scope, keyHash]);
}

export async function clearTiDBAdminLoginFailures(keyHash) {
  return clearTiDBRateLimit("admin-login", keyHash);
}

export async function clearAllTiDBAdminLoginFailures() {
  if (!pool || !isConfigured) {
    throw new Error("TiDB must be initialized before clearing login lockouts.");
  }
  await pool.execute("DELETE FROM request_limits WHERE scope = ?", ["admin-login"]);
}

function hashAdminSessionToken(token) {
  return createHash("sha256").update(String(token)).digest("hex");
}

export function createAdminSessionRepository(database) {
  return {
    async create(token, expiresAt) {
      if (typeof token !== "string" || !token || !(expiresAt instanceof Date) || Number.isNaN(expiresAt.getTime())) {
        throw new TypeError("Invalid Admin session parameters.");
      }
      await database.execute(
        "INSERT INTO admin_sessions (session_hash, expires_at) VALUES (?, ?)",
        [hashAdminSessionToken(token), expiresAt],
      );
      await database.execute(
        "DELETE FROM admin_sessions WHERE expires_at < UTC_TIMESTAMP(3) OR revoked_at IS NOT NULL",
      );
      return true;
    },
    async validate(token) {
      if (typeof token !== "string" || !token) return false;
      const [rows] = await database.execute(
        `SELECT 1 FROM admin_sessions
         WHERE session_hash = ?
           AND expires_at > UTC_TIMESTAMP(3)
           AND revoked_at IS NULL
         LIMIT 1`,
        [hashAdminSessionToken(token)],
      );
      return rows.length > 0;
    },
    async revoke(token) {
      if (typeof token !== "string" || !token) return false;
      const [result] = await database.execute(
        `UPDATE admin_sessions
         SET revoked_at = UTC_TIMESTAMP(3)
         WHERE session_hash = ? AND revoked_at IS NULL`,
        [hashAdminSessionToken(token)],
      );
      return result.affectedRows > 0;
    },
    async revokeAll() {
      await database.execute(
        "UPDATE admin_sessions SET revoked_at = UTC_TIMESTAMP(3) WHERE revoked_at IS NULL",
      );
      await database.execute(
        "DELETE FROM admin_sessions WHERE expires_at < UTC_TIMESTAMP(3)",
      );
      return true;
    },
  };
}

export async function createTiDBAdminSession(token, expiresAt) {
  return createAdminSessionRepository(requireTiDBPool("creating an Admin session")).create(token, expiresAt);
}

export async function validateTiDBAdminSession(token) {
  return createAdminSessionRepository(requireTiDBPool("validating an Admin session")).validate(token);
}

export async function revokeTiDBAdminSession(token) {
  return createAdminSessionRepository(requireTiDBPool("revoking an Admin session")).revoke(token);
}

export async function revokeAllTiDBAdminSessions() {
  return createAdminSessionRepository(requireTiDBPool("revoking Admin sessions")).revokeAll();
}

export function createAdminCredentialRepository(database) {
  return {
    async getCredential() {
      const [rows] = await database.execute(
        "SELECT login_id, password_salt, password_hash, admin_name, admin_email FROM admin_credentials WHERE id = 1 LIMIT 1",
      );
      if (!rows[0]) return null;
      return {
        algorithm: "scrypt",
        loginId: rows[0].login_id || "",
        salt: rows[0].password_salt,
        hash: rows[0].password_hash,
        adminName: rows[0].admin_name || "",
        adminEmail: rows[0].admin_email || "",
      };
    },
    async saveCredential(credential) {
      await database.execute(
        `INSERT INTO admin_credentials
           (id, login_id, password_salt, password_hash, admin_name, admin_email, reset_token_hash, reset_token_expires_at)
         VALUES (1, ?, ?, ?, ?, ?, NULL, NULL)
         ON DUPLICATE KEY UPDATE
           login_id = VALUES(login_id),
           password_salt = VALUES(password_salt),
           password_hash = VALUES(password_hash),
           admin_name = VALUES(admin_name),
           admin_email = VALUES(admin_email),
           reset_token_hash = NULL,
           reset_token_expires_at = NULL`,
        [
          credential.loginId || null,
          credential.salt,
          credential.hash,
          credential.adminName || null,
          credential.adminEmail || null,
        ],
      );
    },
    async saveResetToken(credential, tokenHash, expiresAt) {
      await database.execute(
        `INSERT INTO admin_credentials
           (id, login_id, password_salt, password_hash, admin_name, admin_email, reset_token_hash, reset_token_expires_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           password_salt = VALUES(password_salt),
           password_hash = VALUES(password_hash),
           admin_name = COALESCE(admin_name, VALUES(admin_name)),
           admin_email = COALESCE(admin_email, VALUES(admin_email)),
           reset_token_hash = VALUES(reset_token_hash),
           reset_token_expires_at = VALUES(reset_token_expires_at)`,
        [
          credential.loginId || null,
          credential.salt,
          credential.hash,
          credential.adminName || null,
          credential.adminEmail || null,
          tokenHash,
          expiresAt,
        ],
      );
    },
    async getProfile() {
      const [rows] = await database.execute(
        "SELECT login_id, admin_name, admin_email FROM admin_credentials WHERE id = 1 LIMIT 1",
      );
      if (!rows[0]) return null;
      return {
        loginId: rows[0].login_id || "",
        name: rows[0].admin_name || "",
        email: rows[0].admin_email || "",
      };
    },
    async saveProfile(profile, credential) {
      await database.execute(
        `INSERT INTO admin_credentials
           (id, login_id, password_salt, password_hash, admin_name, admin_email, reset_token_hash, reset_token_expires_at)
         VALUES (1, ?, ?, ?, ?, ?, NULL, NULL)
         ON DUPLICATE KEY UPDATE
           login_id = VALUES(login_id),
           admin_name = VALUES(admin_name),
           admin_email = VALUES(admin_email)`,
        [profile.loginId, credential.salt, credential.hash, profile.name, profile.email],
      );
    },
    async clearResetToken() {
      await database.execute(
        `UPDATE admin_credentials
         SET reset_token_hash = NULL, reset_token_expires_at = NULL
         WHERE id = 1`,
      );
    },
    async consumeResetToken(tokenHash, credential) {
      const connection = await database.getConnection();
      try {
        await connection.beginTransaction();
        const [rows] = await connection.execute(
          `SELECT id FROM admin_credentials
           WHERE id = 1 AND reset_token_hash = ? AND reset_token_expires_at > UTC_TIMESTAMP(3)
           FOR UPDATE`,
          [tokenHash],
        );
        if (!rows.length) {
          await connection.rollback();
          return false;
        }

        const [result] = await connection.execute(
          `UPDATE admin_credentials
           SET password_salt = ?, password_hash = ?,
               reset_token_hash = NULL, reset_token_expires_at = NULL
           WHERE id = 1 AND reset_token_hash = ?`,
          [credential.salt, credential.hash, tokenHash],
        );
        if (result.affectedRows !== 1) {
          await connection.rollback();
          return false;
        }
        await connection.commit();
        return true;
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    },
  };
}

export async function getTiDBAdminCredential() {
  return createAdminCredentialRepository(requireTiDBPool("loading Admin credentials")).getCredential();
}

export async function getTiDBAdminProfile() {
  return createAdminCredentialRepository(requireTiDBPool("loading the Admin profile")).getProfile();
}

export async function saveTiDBAdminCredential(credential) {
  return createAdminCredentialRepository(requireTiDBPool("saving Admin credentials")).saveCredential(credential);
}

export async function saveTiDBAdminProfile(profile, credential) {
  return createAdminCredentialRepository(requireTiDBPool("saving the Admin profile"))
    .saveProfile(profile, credential);
}

export async function saveTiDBAdminPasswordReset(credential, tokenHash, expiresAt) {
  return createAdminCredentialRepository(requireTiDBPool("saving an Admin password reset"))
    .saveResetToken(credential, tokenHash, expiresAt);
}

export async function clearTiDBAdminPasswordReset() {
  return createAdminCredentialRepository(requireTiDBPool("clearing an Admin password reset")).clearResetToken();
}

export async function consumeTiDBAdminPasswordReset(tokenHash, credential) {
  return createAdminCredentialRepository(requireTiDBPool("consuming an Admin password reset"))
    .consumeResetToken(tokenHash, credential);
}

function mapTiDBLead(row) {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone || "",
    destination: row.destination || "",
    travelDate: row.travel_date
      ? row.travel_date instanceof Date
        ? row.travel_date.toISOString().slice(0, 10)
        : String(row.travel_date).slice(0, 10)
      : "",
    travelers: row.travelers || "",
    deliveryMethod: row.delivery_method,
    customFields: parseJson(row.custom_fields) || {},
    deliveryStatus: row.delivery_status,
    adminEmailStatus: row.admin_email_status || "legacy",
    customerEmailStatus: row.customer_email_status || "not_applicable",
    adminEmailError: row.admin_email_error || "",
    customerEmailError: row.customer_email_error || "",
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export async function listTiDBLeads() {
  if (!pool || !isConfigured) {
    throw new Error("TiDB must be initialized before listing leads.");
  }
  const [rows] = await pool.query(
    `SELECT id, name, phone, destination, travel_date, travelers, delivery_method,
       custom_fields, delivery_status, admin_email_status, customer_email_status,
       admin_email_error, customer_email_error, created_at
     FROM leads ORDER BY created_at DESC, id DESC`,
  );
  return rows.map(mapTiDBLead);
}

export async function getTiDBLead(id) {
  if (!pool || !isConfigured) {
    throw new Error("TiDB must be initialized before reading an enquiry.");
  }
  const [rows] = await pool.execute(
    `SELECT id, name, phone, destination, travel_date, travelers, delivery_method,
       custom_fields, delivery_status, admin_email_status, customer_email_status,
       admin_email_error, customer_email_error, created_at
     FROM leads WHERE id = ? LIMIT 1`,
    [id],
  );
  return rows[0] ? mapTiDBLead(rows[0]) : null;
}

const emailNotificationColumns = {
  admin: {
    status: "admin_email_status",
    attempts: "admin_email_attempts",
    error: "admin_email_error",
    lastAttempt: "admin_email_last_attempt_at",
  },
  customer: {
    status: "customer_email_status",
    attempts: "customer_email_attempts",
    error: "customer_email_error",
    lastAttempt: "customer_email_last_attempt_at",
  },
};

export async function claimTiDBLeadNotification(id, channel) {
  if (!pool || !isConfigured) {
    throw new Error("TiDB must be initialized before claiming an email notification.");
  }
  const columns = emailNotificationColumns[channel];
  if (!columns || !/^[\da-f-]{36}$/i.test(id)) throw new Error("Invalid email notification claim.");
  const [result] = await pool.execute(
    `UPDATE leads SET ${columns.status} = 'sending', ${columns.attempts} = ${columns.attempts} + 1,
       ${columns.error} = NULL, ${columns.lastAttempt} = CURRENT_TIMESTAMP(3)
     WHERE id = ? AND ${columns.status} IN ('pending', 'failed', 'not_configured')`,
    [id],
  );
  return result.affectedRows === 1;
}

export async function finishTiDBLeadNotification(id, channel, status, failureCode = null) {
  if (!pool || !isConfigured) {
    throw new Error("TiDB must be initialized before updating an email notification.");
  }
  const columns = emailNotificationColumns[channel];
  if (
    !columns ||
    !/^[\da-f-]{36}$/i.test(id) ||
    !["sent", "failed", "not_configured"].includes(status) ||
    failureCode !== null && !/^[A-Z0-9_-]{1,40}$/.test(failureCode)
  ) {
    throw new Error("Invalid email notification status.");
  }
  await pool.execute(
    `UPDATE leads SET ${columns.status} = ?, ${columns.error} = ?
     WHERE id = ? AND ${columns.status} = 'sending'`,
    [status, failureCode, id],
  );
}

export async function saveTiDBAnalyticsPageView(event) {
  if (!analyticsRepository || !isConfigured) {
    throw new Error("TiDB analytics storage is not initialized.");
  }
  return analyticsRepository.recordPageView(event);
}

export async function getTiDBAnalyticsDashboard(filters) {
  if (!analyticsRepository || !isConfigured) {
    throw new Error("TiDB analytics storage is not initialized.");
  }
  return analyticsRepository.getDashboard(filters);
}

export async function closeTiDB() {
  if (pool) await pool.end();
  pool = null;
  analyticsRepository = null;
  isConfigured = false;
  initialized = false;
  lastRateLimitCleanupAt = 0;
}
