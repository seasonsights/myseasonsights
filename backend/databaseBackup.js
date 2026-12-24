import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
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
export const BACKUP_TABLES = [...LEGACY_BACKUP_TABLES, "analytics_events"];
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

const BACKUP_FORMAT = "seasonsights-tidb-relational-backup";
const BACKUP_VERSION = 2;
const MAX_BACKUP_SIZE_BYTES = 512 * 1024 * 1024;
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
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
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

function metadataFrom(document, sizeBytes) {
  return {
    id: document.id,
    createdAt: document.createdAt,
    sizeBytes,
    tableCounts: Object.fromEntries(Object.entries(document.tables).map(([table, value]) => [table, value.rows.length])),
  };
}

async function ensureBackupDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
}

async function writeVerifiedBackup(pool, {
  directory = defaultBackupDirectory,
  retentionCount = 10,
} = {}) {
  if (!pool) throw new Error("TiDB must be initialized before creating a database backup.");
  await ensureBackupDirectory(directory);

  const id = `${new Date().toISOString().replace(/[-:]/g, "").replace(/\.(\d{3})Z$/, "-$1Z")}-${randomUUID()}`;
  const payload = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    id,
    createdAt: new Date().toISOString(),
    tables: {},
  };

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    for (const table of BACKUP_TABLES) {
      const { createStatement, columns } = await readTableSchema(connection, table);
      const [rows] = await connection.query(`SELECT * FROM \`${table}\``);
      payload.tables[table] = {
        schema: createStatement,
        rows: rows.map((row) => normalizeDatabaseRow(row, columns)),
      };
    }
    await connection.commit();
  } catch (error) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      console.error("Database backup snapshot rollback failed:", rollbackError.stack || rollbackError.message);
    }
    throw error;
  } finally {
    connection.release();
  }

  const document = { ...payload, checksum: checksum(payload) };
  const bytes = Buffer.from(`${JSON.stringify(document)}\n`, "utf8");
  if (bytes.length > MAX_BACKUP_SIZE_BYTES) {
    throw new Error(`Database backup exceeds the ${MAX_BACKUP_SIZE_BYTES} byte safety limit.`);
  }

  const filename = `${id}.json`;
  const finalPath = path.join(directory, filename);
  const temporaryPath = path.join(directory, `.${id}.${randomUUID()}.tmp`);
  let integrityVerified = false;
  try {
    await writeFile(temporaryPath, bytes, { flag: "wx", mode: 0o600 });
    await rename(temporaryPath, finalPath);
    const verified = await readDatabaseBackup(id, { directory });
    integrityVerified = true;
    const info = await lstat(finalPath);
    await pruneBackups(directory, retentionCount, id);
    return metadataFrom(verified, info.size);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    if (!integrityVerified) await unlink(finalPath).catch(() => {});
    throw error;
  }
}

function validateBackupDocument(document, expectedId) {
  if (
    !document ||
    document.format !== BACKUP_FORMAT ||
    ![1, BACKUP_VERSION].includes(document.version) ||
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
  const expectedTables = document.version === 1 ? LEGACY_BACKUP_TABLES : BACKUP_TABLES;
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

function encodeDatabaseValue(value, columnType) {
  if (value === null || value === undefined) return null;
  return columnType.toLowerCase().startsWith("json") ? JSON.stringify(value) : value;
}

export async function restoreDatabaseBackup(pool, id, {
  confirmation,
  directory = defaultBackupDirectory,
  retentionCount = 10,
} = {}) {
  if (confirmation !== `RESTORE ${id}`) {
    throw backupError(`Explicit confirmation must match "RESTORE ${id}".`);
  }
  if (!pool) throw new Error("TiDB must be initialized before restoring a database backup.");

  const document = await readDatabaseBackup(id, { directory });
  await verifySchemaCompatibility(pool, document);

  const safetyBackup = await createDatabaseBackup(pool, { directory, retentionCount });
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
            if (Object.hasOwn(row, name)) return encodeDatabaseValue(row[name], type);
            if (table === "leads" && Object.hasOwn(LEAD_NOTIFICATION_DEFAULTS, name)) {
              return encodeDatabaseValue(LEAD_NOTIFICATION_DEFAULTS[name], type);
            }
            if (TRIP_AUDIT_TABLES.has(table) && Object.hasOwn(TRIP_AUDIT_DEFAULTS, name)) {
              return encodeDatabaseValue(TRIP_AUDIT_DEFAULTS[name], type);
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
    tableCounts: Object.fromEntries(Object.entries(document.tables).map(([table, value]) => [table, value.rows.length])),
  };
}
