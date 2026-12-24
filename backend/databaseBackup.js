import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LEGACY_BACKUP_TABLES = [
  "regions",
  "seasons",
  "destinations",
  "pilgrimages",
  "packages",
  "trip_prices",
  "trip_media",
  "site_content",
  "hero_slides",
  "leads",
  "request_limits",
];
const VERSION_2_BACKUP_TABLES = [...LEGACY_BACKUP_TABLES, "analytics_events"];
export const BACKUP_TABLES = [...VERSION_2_BACKUP_TABLES, "media_assets", "media_asset_blobs"];
const LEAD_NOTIFICATION_DEFAULTS = {
  admin_email_status: "legacy",
  customer_email_status: "not_applicable",
  admin_email_attempts: 0,
  customer_email_attempts: 0,
  admin_email_error: null,
  customer_email_error: null,
  admin_email_last_attempt_at: null,
  customer_email_last_attempt_at: null,
};
const TRIP_AUDIT_DEFAULTS = {
  created_at: null,
  created_by: null,
  updated_by: null,
};
const TRIP_AUDIT_TABLES = new Set(["destinations", "pilgrimages"]);

export const BACKUP_FORMAT = "seasonsights-tidb-relational-backup";
export const BACKUP_VERSION = 3;
export const MAX_BACKUP_SIZE_BYTES = 512 * 1024 * 1024;
const MAX_MEDIA_FILE_BYTES = 25 * 1024 * 1024;
const MAX_MEDIA_BACKUP_BYTES = 256 * 1024 * 1024;
const MAX_MEDIA_ASSET_COUNT = 100_000;
const MAX_BACKUP_ROW_BYTES = 40 * 1024 * 1024;
const BACKUP_IO_CHUNK_BYTES = 256 * 1024;
const MEDIA_CONTENT_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "video/mp4",
  "video/webm",
]);
const backendDirectory = path.dirname(fileURLToPath(import.meta.url));
const defaultBackupDirectory = path.join(backendDirectory, "storage", "database-backups");
const backupIdPattern = /^\d{8}T\d{6}-\d{3}Z-[0-9a-f-]{36}$/;

function backupError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export function getBackupRetentionCount(value = process.env.DATABASE_BACKUP_RETENTION_COUNT) {
  if (value === undefined || value === "") return 10;
  if (!/^\d+$/.test(String(value))) {
    throw new Error("DATABASE_BACKUP_RETENTION_COUNT must be an integer between 1 and 1000.");
  }
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1 || count > 1000) {
    throw new Error("DATABASE_BACKUP_RETENTION_COUNT must be an integer between 1 and 1000.");
  }
  return count;
}

function checksum(payload) {
  const hash = createHash("sha256");
  const writeValue = (value) => {
    if (value === null || typeof value !== "object") {
      hash.update(JSON.stringify(value));
      return;
    }
    if (Array.isArray(value)) {
      hash.update("[");
      value.forEach((item, index) => {
        if (index) hash.update(",");
        writeValue(item);
      });
      hash.update("]");
      return;
    }
    hash.update("{");
    let first = true;
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      if (!first) hash.update(",");
      first = false;
      hash.update(JSON.stringify(key));
      hash.update(":");
      writeValue(item);
    }
    hash.update("}");
  };
  writeValue(payload);
  return hash.digest("hex");
}

function normalizeDate(value, columnType) {
  const isoValue = value.toISOString();
  if (columnType.toLowerCase().startsWith("date") && !columnType.toLowerCase().startsWith("datetime")) {
    return isoValue.slice(0, 10);
  }
  return `${isoValue.slice(0, 10)} ${isoValue.slice(11, 23)}`;
}

async function readTableSchema(database, table) {
  const [schemaRows] = await database.query(`SHOW CREATE TABLE \`${table}\``);
  const createStatement = schemaRows[0]?.["Create Table"];
  if (typeof createStatement !== "string" || !createStatement) {
    throw new Error(`Could not read the ${table} table definition.`);
  }

  const [columnRows] = await database.query(`SHOW COLUMNS FROM \`${table}\``);
  const columns = columnRows.map((column) => ({
    name: column.Field,
    type: String(column.Type || ""),
    nullable: column.Null,
    default: column.Default,
  }));
  if (!columns.length) throw new Error(`Could not read the ${table} table columns.`);

  return { createStatement, columns };
}

function normalizeDatabaseRow(row, columns) {
  const typesByName = new Map(columns.map((column) => [column.name, column.type]));
  return Object.fromEntries(Object.entries(row).map(([key, value]) => {
    const columnType = typesByName.get(key) || "";
    if (value instanceof Date) return [key, normalizeDate(value, columnType)];
    if (columnType.toLowerCase().startsWith("json") && typeof value === "string") {
      try {
        return [key, JSON.parse(value)];
      } catch {
        return [key, value];
      }
    }
    return [key, value];
  }));
}

async function ensureBackupDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
}

function parseByteLength(value) {
  if (
    (typeof value !== "number" && typeof value !== "string") ||
    !/^\d+$/.test(String(value))
  ) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function validateMediaMetadata(row) {
  const mediaId = row?.media_id;
  const byteLength = parseByteLength(row?.byte_length);
  const expectedType = row?.media_type === "image" ? "image/" : "video/";
  if (
    !["image", "video"].includes(row?.media_type) ||
    typeof mediaId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(mediaId) ||
    typeof row.url_key !== "string" ||
    !row.url_key ||
    row.url_key.length > 255 ||
    typeof row.file_name !== "string" ||
    !row.file_name ||
    row.file_name.length > 255 ||
    typeof row.content_type !== "string" ||
    !MEDIA_CONTENT_TYPES.has(row.content_type) ||
    !row.content_type.startsWith(expectedType) ||
    !Number.isInteger(byteLength) ||
    byteLength < 1 ||
    byteLength > MAX_MEDIA_FILE_BYTES ||
    typeof row.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/i.test(row.sha256)
  ) {
    throw backupError(`The media metadata for ${String(mediaId || "an asset")} is invalid.`);
  }
  return { mediaId, byteLength, sha256: row.sha256.toLowerCase() };
}

async function* streamRows(database, sql) {
  const query = database.query(sql);
  if (typeof query?.stream === "function") {
    for await (const row of query.stream({ highWaterMark: 1 })) yield row;
    return;
  }
  const [rows] = await query;
  for (const row of rows) yield row;
}

async function writeFileChunk(fileHandle, text) {
  const bytes = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await fileHandle.write(bytes, offset, bytes.length - offset);
    if (!bytesWritten) throw new Error("Could not write the database backup file.");
    offset += bytesWritten;
  }
}

function jsonStringByteLength(value, limit) {
  let length = 2;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) {
      length += 2;
    } else if (code <= 0x1f) {
      length += code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d
        ? 2
        : 6;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        length += 4;
        index += 1;
      } else {
        length += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      length += 6;
    } else if (code < 0x80) {
      length += 1;
    } else if (code < 0x800) {
      length += 2;
    } else {
      length += 3;
    }
    if (length > limit) return length;
  }
  return length;
}

function jsonValueByteLength(value, limit) {
  if (typeof value === "string") return jsonStringByteLength(value, limit);
  if (value === null || typeof value !== "object") {
    return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
  }
  let length = 2;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      if (index) length += 1;
      length += jsonValueByteLength(item, limit - length);
      if (length > limit) return length;
    }
    return length;
  }
  let first = true;
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    if (!first) length += 1;
    first = false;
    length += jsonStringByteLength(key, limit - length) + 1;
    length += jsonValueByteLength(item, limit - length);
    if (length > limit) return length;
  }
  return length;
}

async function writeJsonValue(value, writePayload) {
  if (value === null || typeof value !== "object") {
    await writePayload(JSON.stringify(value) ?? "null");
    return;
  }
  if (Array.isArray(value)) {
    await writePayload("[");
    for (const [index, item] of value.entries()) {
      if (index) await writePayload(",");
      await writeJsonValue(item, writePayload);
    }
    await writePayload("]");
    return;
  }
  await writePayload("{");
  let first = true;
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    if (!first) await writePayload(",");
    first = false;
    await writePayload(`${JSON.stringify(key)}:`);
    await writeJsonValue(item, writePayload);
  }
  await writePayload("}");
}

async function readMediaBlobBackupRow(connection, mediaId, metadata) {
  const hash = createHash("sha256");
  const encodedChunks = [];
  let carry = Buffer.alloc(0);
  for (let offset = 0; offset < metadata.byteLength; offset += BACKUP_IO_CHUNK_BYTES) {
    const requestedLength = Math.min(BACKUP_IO_CHUNK_BYTES, metadata.byteLength - offset);
    const [rows] = await connection.execute(
      "SELECT SUBSTRING(file_data, ?, ?) AS file_data FROM media_asset_blobs WHERE media_id = ?",
      [offset + 1, requestedLength, mediaId],
    );
    const chunk = rows[0]?.file_data;
    if (!Buffer.isBuffer(chunk) || chunk.length !== requestedLength) {
      throw backupError(`The binary data for media ${mediaId} is incomplete.`);
    }
    hash.update(chunk);
    const combined = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    const completeLength = combined.length - (combined.length % 3);
    if (completeLength) encodedChunks.push(combined.subarray(0, completeLength).toString("base64"));
    carry = Buffer.from(combined.subarray(completeLength));
  }
  if (carry.length) encodedChunks.push(carry.toString("base64"));
  const actualSha256 = hash.digest("hex");
  if (actualSha256 !== metadata.sha256) {
    throw backupError(`The binary checksum for media ${mediaId} does not match its metadata.`);
  }
  return {
    media_id: mediaId,
    file_data: {
      encoding: "base64",
      byteLength: metadata.byteLength,
      sha256: actualSha256,
      data: encodedChunks.join(""),
    },
  };
}

async function writeVerifiedBackup(pool, {
  directory = defaultBackupDirectory,
  retentionCount = 10,
} = {}) {
  if (!pool) throw new Error("TiDB must be initialized before creating a database backup.");
  await ensureBackupDirectory(directory);

  const id = `${new Date().toISOString().replace(/[-:]/g, "").replace(/\.(\d{3})Z$/, "-$1Z")}-${randomUUID()}`;
  const filename = `${id}.json`;
  const finalPath = path.join(directory, filename);
  const temporaryPath = path.join(directory, `.${id}.${randomUUID()}.tmp`);
  const createdAt = new Date().toISOString();
  const payloadHash = createHash("sha256");
  const mediaById = new Map();
  const urlKeys = new Set();
  const tableCounts = {};
  let fileSize = 0;
  let connection;
  let fileHandle;
  let transactionStarted = false;
  let integrityVerified = false;
  try {
    fileHandle = await open(temporaryPath, "wx", 0o600);
    connection = await pool.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;

    const writeRaw = async (text) => {
      const size = Buffer.byteLength(text, "utf8");
      if (fileSize + size > MAX_BACKUP_SIZE_BYTES) {
        throw backupError(`Database backup exceeds the ${MAX_BACKUP_SIZE_BYTES} byte safety limit.`, 413);
      }
      await writeFileChunk(fileHandle, text);
      fileSize += size;
    };
    const writePayload = async (text) => {
      payloadHash.update(text, "utf8");
      await writeRaw(text);
    };
    const writeRow = async (row, isFirst) => {
      if (!isFirst) await writePayload(",");
      if (jsonValueByteLength(row, MAX_BACKUP_ROW_BYTES) > MAX_BACKUP_ROW_BYTES) {
        throw backupError(`A database backup row exceeds the ${MAX_BACKUP_ROW_BYTES} byte safety limit.`, 413);
      }
      await writeJsonValue(row, writePayload);
    };

    await writePayload(
      `{"format":${JSON.stringify(BACKUP_FORMAT)},"version":${BACKUP_VERSION},"id":${JSON.stringify(id)},"createdAt":${JSON.stringify(createdAt)},"tables":{`,
    );
    for (const [tableIndex, table] of BACKUP_TABLES.entries()) {
      const { createStatement, columns } = await readTableSchema(connection, table);
      if (tableIndex) await writePayload(",");
      await writePayload(
        `${JSON.stringify(table)}:{"schema":${JSON.stringify(createStatement)},"rows":[`,
      );
      let rowCount = 0;
      const addRow = async (row) => {
        await writeRow(row, rowCount === 0);
        rowCount += 1;
      };

      if (table === "media_assets") {
        let totalMediaBytes = 0;
        for await (const rawRow of streamRows(connection, `SELECT * FROM \`${table}\``)) {
          const row = normalizeDatabaseRow(rawRow, columns);
          const metadata = validateMediaMetadata(row);
          if (mediaById.has(metadata.mediaId) || urlKeys.has(row.url_key)) {
            throw backupError("The media tables contain duplicate identifiers or URL keys.");
          }
          if (mediaById.size >= MAX_MEDIA_ASSET_COUNT) {
            throw backupError(`Media backup exceeds the ${MAX_MEDIA_ASSET_COUNT} asset safety limit.`, 413);
          }
          totalMediaBytes += metadata.byteLength;
          if (totalMediaBytes > MAX_MEDIA_BACKUP_BYTES) {
            throw backupError(`Media backup exceeds the ${MAX_MEDIA_BACKUP_BYTES} byte safety limit.`, 413);
          }
          mediaById.set(metadata.mediaId, metadata);
          urlKeys.add(row.url_key);
          await addRow(row);
        }
      } else if (table === "media_asset_blobs") {
        const [blobRows] = await connection.query(
          "SELECT media_id, OCTET_LENGTH(file_data) AS byte_length FROM media_asset_blobs ORDER BY media_id",
        );
        if (blobRows.length !== mediaById.size) {
          throw backupError("Media metadata and binary rows are incomplete or inconsistent.");
        }
        for (const blobRow of blobRows) {
          const mediaId = String(blobRow.media_id);
          const metadata = mediaById.get(mediaId);
          const storedLength = parseByteLength(blobRow.byte_length);
          if (!metadata || storedLength !== metadata.byteLength) {
            throw backupError(`The binary length for media ${mediaId} does not match its metadata.`);
          }
          await addRow(await readMediaBlobBackupRow(connection, mediaId, metadata));
        }
      } else {
        for await (const rawRow of streamRows(connection, `SELECT * FROM \`${table}\``)) {
          await addRow(normalizeDatabaseRow(rawRow, columns));
        }
      }

      if (table === "media_asset_blobs" && rowCount !== mediaById.size) {
        throw backupError("Media metadata and binary rows are incomplete or inconsistent.");
      }
      tableCounts[table] = rowCount;
      await writePayload("]}");
    }
    await writePayload("}");
    payloadHash.update("}", "utf8");
    const digest = payloadHash.digest("hex");
    await writeRaw(`,"checksum":${JSON.stringify(digest)}}\n`);

    await connection.commit();
    transactionStarted = false;
    connection.release();
    connection = null;
    await fileHandle.sync();
    await fileHandle.close();
    fileHandle = null;
    await rename(temporaryPath, finalPath);
    const verified = await readDatabaseBackup(id, { directory });
    integrityVerified = true;
    const info = await lstat(finalPath);
    await pruneBackups(directory, retentionCount, id);
    return {
      id: verified.id,
      createdAt: verified.createdAt,
      version: verified.version,
      sizeBytes: info.size,
      tableCounts,
    };
  } catch (error) {
    if (transactionStarted && connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error("Database backup snapshot rollback failed:", rollbackError.stack || rollbackError.message);
      }
    }
    connection?.release();
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
    }
    await unlink(temporaryPath).catch(() => {});
    if (!integrityVerified) await unlink(finalPath).catch(() => {});
    throw error;
  }
}

function validateMediaBackupRows(document) {
  const mediaRows = document.tables.media_assets.rows;
  const blobRows = document.tables.media_asset_blobs.rows;
  const mediaById = new Map();
  const urlKeys = new Set();
  let totalBytes = 0;

  for (const row of mediaRows) {
    const metadata = validateMediaMetadata(row);
    if (mediaById.has(metadata.mediaId) || urlKeys.has(row.url_key)) {
      throw backupError("The media backup contains duplicate identifiers or URL keys.");
    }
    if (mediaById.size >= MAX_MEDIA_ASSET_COUNT) {
      throw backupError(`Media backup exceeds the ${MAX_MEDIA_ASSET_COUNT} asset safety limit.`, 413);
    }
    totalBytes += metadata.byteLength;
    if (totalBytes > MAX_MEDIA_BACKUP_BYTES) {
      throw backupError(`Media backup exceeds the ${MAX_MEDIA_BACKUP_BYTES} byte safety limit.`, 413);
    }
    mediaById.set(metadata.mediaId, metadata);
    urlKeys.add(row.url_key);
  }
  if (blobRows.length !== mediaById.size) {
    throw backupError("Media metadata and binary rows are incomplete or inconsistent.");
  }

  const seenBlobIds = new Set();
  for (const row of blobRows) {
    const mediaId = row.media_id;
    const metadata = mediaById.get(mediaId);
    const binary = row.file_data;
    if (
      typeof mediaId !== "string" ||
      !metadata ||
      seenBlobIds.has(mediaId) ||
      !binary ||
      typeof binary !== "object" ||
      Array.isArray(binary) ||
      Object.keys(binary).sort().join(",") !== "byteLength,data,encoding,sha256" ||
      binary.encoding !== "base64" ||
      typeof binary.data !== "string" ||
      binary.sha256 !== metadata.sha256 ||
      !/^[a-f0-9]{64}$/.test(binary.sha256)
    ) {
      throw backupError(`The binary backup data for media ${String(mediaId || "an asset")} is invalid.`);
    }
    const byteLength = parseByteLength(binary.byteLength);
    if (
      byteLength !== metadata.byteLength ||
      binary.data.length !== Math.ceil(byteLength / 3) * 4 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(binary.data)
    ) {
      throw backupError(`The binary length for media ${mediaId} does not match its metadata.`);
    }
    const bytes = Buffer.from(binary.data, "base64");
    if (
      bytes.length !== byteLength ||
      bytes.toString("base64") !== binary.data ||
      createHash("sha256").update(bytes).digest("hex") !== metadata.sha256
    ) {
      throw backupError(`The binary checksum for media ${mediaId} does not match its metadata.`);
    }
    seenBlobIds.add(mediaId);
  }
}

export function validateBackupDocument(document, expectedId) {
  if (
    !document ||
    document.format !== BACKUP_FORMAT ||
    ![1, 2, BACKUP_VERSION].includes(document.version) ||
    document.id !== expectedId ||
    !backupIdPattern.test(document.id) ||
    typeof document.createdAt !== "string" ||
    !Number.isFinite(Date.parse(document.createdAt)) ||
    !document.tables ||
    typeof document.tables !== "object" ||
    Array.isArray(document.tables) ||
    typeof document.checksum !== "string" ||
    !/^[a-f0-9]{64}$/.test(document.checksum)
  ) {
    throw backupError("The database backup file is invalid.");
  }

  const tableNames = Object.keys(document.tables).sort();
  const expectedTables = document.version === 1
    ? LEGACY_BACKUP_TABLES
    : document.version === 2
      ? VERSION_2_BACKUP_TABLES
      : BACKUP_TABLES;
  if (JSON.stringify(tableNames) !== JSON.stringify([...expectedTables].sort())) {
    throw backupError("The database backup does not contain the required table set.");
  }
  for (const table of expectedTables) {
    const tableData = document.tables[table];
    if (
      !tableData ||
      typeof tableData.schema !== "string" ||
      !tableData.schema ||
      !Array.isArray(tableData.rows) ||
      tableData.rows.some((row) => !row || typeof row !== "object" || Array.isArray(row))
    ) {
      throw backupError(`The ${table} backup data is invalid.`);
    }
  }

  const payload = { ...document };
  delete payload.checksum;
  const expectedChecksum = Buffer.from(checksum(payload), "hex");
  const actualChecksum = Buffer.from(document.checksum, "hex");
  if (!timingSafeEqual(expectedChecksum, actualChecksum)) {
    throw backupError("The database backup integrity check failed.");
  }
  if (document.version === 3) validateMediaBackupRows(document);
  return document;
}

export async function readDatabaseBackup(id, { directory = defaultBackupDirectory } = {}) {
  if (typeof id !== "string" || !backupIdPattern.test(id)) {
    throw backupError("The requested database backup was not found.", 404);
  }
  const filename = `${id}.json`;
  const filePath = path.join(directory, filename);
  let fileInfo;
  try {
    fileInfo = await lstat(filePath);
  } catch (error) {
    if (error.code === "ENOENT") throw backupError("The requested database backup was not found.", 404);
    throw error;
  }
  if (!fileInfo.isFile() || fileInfo.size > MAX_BACKUP_SIZE_BYTES) {
    throw backupError("The database backup file is invalid.");
  }
  const bytes = await readFile(filePath);
  if (bytes.length > MAX_BACKUP_SIZE_BYTES) {
    throw backupError("The database backup file is invalid.");
  }
  let document;
  try {
    document = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw backupError("The database backup file is invalid.");
  }
  return validateBackupDocument(document, id);
}

async function pruneBackups(directory, retentionCount, newestId) {
  if (!Number.isInteger(retentionCount) || retentionCount < 1 || retentionCount > 1000) {
    throw new Error("Database backup retention must be an integer between 1 and 1000.");
  }
  const entries = await readdir(directory, { withFileTypes: true });
  const backups = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const id = entry.name.slice(0, -5);
    if (!backupIdPattern.test(id)) continue;
    const info = await lstat(path.join(directory, entry.name));
    backups.push({ id, modifiedAt: info.mtimeMs });
  }
  backups.sort((left, right) => right.modifiedAt - left.modifiedAt);
  const retained = new Set([newestId, ...backups.slice(0, Math.max(0, retentionCount - 1)).map(({ id: backupId }) => backupId)]);
  await Promise.all(backups.filter(({ id: backupId }) => !retained.has(backupId)).map(
    ({ id: backupId }) => unlink(path.join(directory, `${backupId}.json`)),
  ));
}

export async function createDatabaseBackup(pool, options = {}) {
  return writeVerifiedBackup(pool, options);
}

export async function listDatabaseBackups({ directory = defaultBackupDirectory } = {}) {
  await ensureBackupDirectory(directory);
  const entries = await readdir(directory, { withFileTypes: true });
  const backups = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const id = entry.name.slice(0, -5);
    if (!backupIdPattern.test(id)) continue;
    const info = await lstat(path.join(directory, entry.name));
    backups.push({
      id,
      createdAt: new Date(info.mtimeMs).toISOString(),
      sizeBytes: info.size,
    });
  }
  return backups.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

function normalizeSchema(schema) {
  return schema
    .replace(/AUTO_INCREMENT\s*=\s*\d+/gi, "AUTO_INCREMENT")
    .trim();
}

function schemaColumnDefinitions(schema) {
  return new Map([...schema.matchAll(/^\s*`([^`]+)`\s+(.+?)\s*$/gm)]
    .map(([, name, definition]) => [name, definition.replace(/,\s*$/, "").trim()]));
}

function isLeadNotificationColumnCompatible(column) {
  const type = column.type.toLowerCase().replace(/^int\(10\)/, "int");
  const expected = {
    admin_email_status: ["varchar(24)", "NO", "legacy"],
    customer_email_status: ["varchar(24)", "NO", "not_applicable"],
    admin_email_attempts: ["int unsigned", "NO", "0"],
    customer_email_attempts: ["int unsigned", "NO", "0"],
    admin_email_error: ["varchar(40)", "YES", null],
    customer_email_error: ["varchar(40)", "YES", null],
    admin_email_last_attempt_at: ["datetime(3)", "YES", null],
    customer_email_last_attempt_at: ["datetime(3)", "YES", null],
  }[column.name];
  if (!expected || type !== expected[0] || column.nullable !== expected[1]) return false;
  if (expected[2] === null) return column.default === null || column.default === "NULL";
  return String(column.default) === expected[2];
}

function hasCompatibleLeadNotificationExtension(backupSchema, liveSchema, liveColumns) {
  const backupDefinitions = schemaColumnDefinitions(backupSchema);
  const liveDefinitions = schemaColumnDefinitions(liveSchema);
  const notificationNames = new Set(Object.keys(LEAD_NOTIFICATION_DEFAULTS));
  const backupNames = [...backupDefinitions.keys()];
  const liveNames = [...liveDefinitions.keys()];
  const addedNames = liveNames.filter((name) => !backupDefinitions.has(name));
  if (
    addedNames.length !== notificationNames.size ||
    addedNames.some((name) => !notificationNames.has(name)) ||
    [...notificationNames].some((name) => backupDefinitions.has(name))
  ) {
    return false;
  }
  const withoutNotificationColumns = liveSchema
    .split(/\r?\n/)
    .filter((line) => {
      const match = line.match(/^\s*`([^`]+)`\s+/);
      return !match || !notificationNames.has(match[1]);
    })
    .join("\n");
  const addedColumns = liveColumns.filter(({ name }) => notificationNames.has(name));
  return normalizeSchema(withoutNotificationColumns) === normalizeSchema(backupSchema) &&
    addedColumns.length === notificationNames.size &&
    addedColumns.every(isLeadNotificationColumnCompatible) &&
    backupNames.every((name) => liveDefinitions.has(name));
}

function isCompatibleTripAuditColumn(column) {
  const expected = {
    created_at: ["datetime(3)", "YES", null],
    created_by: ["varchar(120)", "YES", null],
    updated_by: ["varchar(120)", "YES", null],
  }[column.name];
  if (!expected || column.type.toLowerCase() !== expected[0] || column.nullable !== expected[1]) {
    return false;
  }
  return column.default === null || column.default === "NULL";
}

function hasCompatibleTripAuditExtension(backupSchema, liveSchema, liveColumns) {
  const backupDefinitions = schemaColumnDefinitions(backupSchema);
  const liveDefinitions = schemaColumnDefinitions(liveSchema);
  const auditNames = new Set(Object.keys(TRIP_AUDIT_DEFAULTS));
  const backupNames = [...backupDefinitions.keys()];
  const liveNames = [...liveDefinitions.keys()];
  const addedNames = liveNames.filter((name) => !backupDefinitions.has(name));
  if (
    addedNames.length !== auditNames.size ||
    addedNames.some((name) => !auditNames.has(name)) ||
    [...auditNames].some((name) => backupDefinitions.has(name))
  ) {
    return false;
  }
  const withoutAuditColumns = liveSchema
    .split(/\r?\n/)
    .filter((line) => {
      const match = line.match(/^\s*`([^`]+)`\s+/);
      return !match || !auditNames.has(match[1]);
    })
    .join("\n")
    .replace(/,\s*\)/, "\n)");
  const addedColumns = liveColumns.filter(({ name }) => auditNames.has(name));
  return normalizeSchema(withoutAuditColumns) === normalizeSchema(backupSchema) &&
    addedColumns.length === auditNames.size &&
    addedColumns.every(isCompatibleTripAuditColumn) &&
    backupNames.every((name) => liveDefinitions.has(name));
}

async function verifySchemaCompatibility(pool, document) {
  for (const table of Object.keys(document.tables)) {
    const { createStatement, columns } = await readTableSchema(pool, table);
    const backupSchema = document.tables[table].schema;
    const schemaMatches = normalizeSchema(createStatement) === normalizeSchema(backupSchema);
    const legacyLeadSchemaMatches = table === "leads" &&
      hasCompatibleLeadNotificationExtension(backupSchema, createStatement, columns);
    const legacyTripAuditSchemaMatches = TRIP_AUDIT_TABLES.has(table) &&
      hasCompatibleTripAuditExtension(backupSchema, createStatement, columns);
    if (!schemaMatches && !legacyLeadSchemaMatches && !legacyTripAuditSchemaMatches) {
      throw backupError(`The ${table} table schema differs from this backup. No records were changed.`, 409);
    }
    const backupColumnNames = new Set(schemaColumnDefinitions(backupSchema).keys());
    if (document.tables[table].rows.some((row) => {
      const rowColumns = Object.keys(row);
      return rowColumns.length !== backupColumnNames.size ||
        rowColumns.some((column) => !backupColumnNames.has(column));
    })) {
      throw backupError(`The ${table} backup rows do not match the live table schema. No records were changed.`, 409);
    }
  }
}

function encodeDatabaseValue(value, columnType, table, column) {
  if (value === null || value === undefined) return null;
  if (table === "media_asset_blobs" && column === "file_data") {
    return Buffer.from(value.data, "base64");
  }
  return columnType.toLowerCase().startsWith("json") ? JSON.stringify(value) : value;
}

export async function restoreDatabaseBackupDocument(pool, document, {
  confirmation,
  id = document.id,
  retentionCount = 10,
  createSafetyBackup,
} = {}) {
  if (confirmation !== `RESTORE ${id}`) {
    throw backupError(`Explicit confirmation must match "RESTORE ${id}".`);
  }
  if (!pool) throw new Error("TiDB must be initialized before restoring a database backup.");

  await verifySchemaCompatibility(pool, document);

  const safetyBackup = typeof createSafetyBackup === "function"
    ? await createSafetyBackup()
    : await createDatabaseBackup(pool, { retentionCount });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const backupTables = Object.keys(document.tables);
    for (const table of [...backupTables].reverse()) {
      await connection.query(`DELETE FROM \`${table}\``);
    }

    for (const table of backupTables) {
      const { columns } = await readTableSchema(pool, table);
      const columnNames = columns.map(({ name }) => name);
      const backupColumnNames = new Set(schemaColumnDefinitions(document.tables[table].schema).keys());
      const quotedColumns = columnNames.map((name) => `\`${name}\``).join(", ");
      const placeholders = columnNames.map(() => "?").join(", ");
      const insertStatement = `INSERT INTO \`${table}\` (${quotedColumns}) VALUES (${placeholders})`;
      for (const row of document.tables[table].rows) {
        const rowColumns = Object.keys(row);
        if (
          rowColumns.length !== backupColumnNames.size ||
          rowColumns.some((column) => !backupColumnNames.has(column))
        ) {
          throw backupError(`The ${table} backup row does not match the live table schema.`, 409);
        }
        await connection.execute(
          insertStatement,
          columns.map(({ name, type }) => {
            if (Object.hasOwn(row, name)) return encodeDatabaseValue(row[name], type, table, name);
            if (table === "leads" && Object.hasOwn(LEAD_NOTIFICATION_DEFAULTS, name)) {
              return encodeDatabaseValue(LEAD_NOTIFICATION_DEFAULTS[name], type, table, name);
            }
            if (TRIP_AUDIT_TABLES.has(table) && Object.hasOwn(TRIP_AUDIT_DEFAULTS, name)) {
              return encodeDatabaseValue(TRIP_AUDIT_DEFAULTS[name], type, table, name);
            }
            throw backupError(`The ${table} backup row does not match the live table schema.`, 409);
          }),
        );
      }
    }
    await connection.commit();
  } catch (error) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      console.error("Database backup restore rollback failed:", rollbackError.stack || rollbackError.message);
    }
    throw error;
  } finally {
    connection.release();
  }

  return {
    restoredBackupId: id,
    safetyBackup,
    mediaIncluded: document.version === 3,
    mediaRestored: document.version === 3,
    tableCounts: Object.fromEntries(Object.entries(document.tables).map(([table, value]) => [table, value.rows.length])),
  };
}

export async function restoreDatabaseBackup(pool, id, {
  confirmation,
  directory = defaultBackupDirectory,
  retentionCount = 10,
} = {}) {
  if (!pool) throw new Error("TiDB must be initialized before restoring a database backup.");
  const document = await readDatabaseBackup(id, { directory });
  return restoreDatabaseBackupDocument(pool, document, {
    confirmation,
    id,
    retentionCount,
    createSafetyBackup: () => createDatabaseBackup(pool, { directory, retentionCount }),
  });
}
