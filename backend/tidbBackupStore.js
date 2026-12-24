import { createHash, randomUUID } from "node:crypto";
import {
  BACKUP_FORMAT,
  BACKUP_TABLES,
  BACKUP_VERSION,
  MAX_BACKUP_SIZE_BYTES,
  validateBackupDocument,
  getBackupRetentionCount,
  restoreDatabaseBackupDocument,
} from "./databaseBackup.js";

export const TIDB_BACKUP_CHUNK_BYTES = 256 * 1024;

function backupError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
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
  }));
  if (!columns.length) throw new Error(`Could not read the ${table} table columns.`);
  return { createStatement, columns };
}

function normalizeRow(row, columns) {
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

function canonicalHashWrite(hash, value) {
  if (value === null || typeof value !== "object") {
    hash.update(JSON.stringify(value));
    return;
  }
  if (Array.isArray(value)) {
    hash.update("[");
    value.forEach((item, index) => {
      if (index) hash.update(",");
      canonicalHashWrite(hash, item);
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
    canonicalHashWrite(hash, item);
  }
  hash.update("}");
}

function canonicalChecksum(payload) {
  const hash = createHash("sha256");
  canonicalHashWrite(hash, payload);
  return hash.digest("hex");
}

async function* streamRows(database, sql) {
  if (typeof database.stream === "function") {
    const stream = database.stream(sql);
    for await (const row of stream) yield row;
    return;
  }
  const [rows] = await database.query(sql);
  for (const row of rows) yield row;
}

function validateMediaRow(row) {
  const allowedTypes = new Set(["image/jpeg", "image/png", "image/webp", "video/mp4", "video/webm"]);
  const byteLength = Number(row?.byte_length);
  if (
    !["image", "video"].includes(row?.media_type) ||
    typeof row?.media_id !== "string" ||
    typeof row?.url_key !== "string" ||
    typeof row?.file_name !== "string" ||
    typeof row?.content_type !== "string" ||
    !allowedTypes.has(row.content_type) ||
    !Number.isSafeInteger(byteLength) ||
    byteLength < 1 ||
    typeof row?.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/i.test(row.sha256)
  ) {
    throw backupError("The TiDB media metadata is invalid.");
  }
  return {
    mediaId: row.media_id,
    byteLength,
    sha256: row.sha256.toLowerCase(),
  };
}

async function readMediaBlobChunk(connection, mediaId, offset, length) {
  const [rows] = await connection.execute(
    "SELECT SUBSTRING(file_data, ?, ?) AS file_data FROM media_asset_blobs WHERE media_id = ?",
    [offset + 1, length, mediaId],
  );
  const chunk = rows[0]?.file_data;
  if (!Buffer.isBuffer(chunk) || chunk.length !== length) {
    throw backupError(`Media binary data for ${mediaId} is incomplete.`);
  }
  return chunk;
}

function jsonString(value) {
  return JSON.stringify(value);
}

export async function createTiDBDatabaseBackup(pool, {
  retentionCount = getBackupRetentionCount(),
} = {}) {
  if (!pool) throw new Error("TiDB must be initialized before creating a database backup.");
  const id = `${new Date().toISOString().replace(/[-:]/g, "").replace(/\.(\d{3})Z$/, "-$1Z")}-${randomUUID()}`;
  const createdAt = new Date().toISOString();
  const tableCounts = {};
  const connection = await pool.getConnection();
  let totalBytes = 0;
  let chunkIndex = 0;
  let textBuffer = "";
  const mediaAssetRows = [];
  const payloadHash = createHash("sha256");
  const documentHash = createHash("sha256");
  payloadHash.update("{");
  payloadHash.update(`${jsonString("format")}:${jsonString(BACKUP_FORMAT)},`);
  payloadHash.update(`${jsonString("version")}:${BACKUP_VERSION},`);
  payloadHash.update(`${jsonString("id")}:${jsonString(id)},`);
  payloadHash.update(`${jsonString("createdAt")}:${jsonString(createdAt)},`);
  payloadHash.update(`${jsonString("tables")}: {`.replace(": {", ":{" ));

  const writeText = async (text) => {
    documentHash.update(text, "utf8");
    textBuffer += text;
    totalBytes += Buffer.byteLength(text, "utf8");
    if (totalBytes > MAX_BACKUP_SIZE_BYTES) {
      throw backupError("Database backup exceeds the 512 MiB safety limit.", 413);
    }
    while (Buffer.byteLength(textBuffer, "utf8") >= TIDB_BACKUP_CHUNK_BYTES) {
      const bytes = Buffer.from(textBuffer, "utf8");
      let cut = Math.min(TIDB_BACKUP_CHUNK_BYTES, bytes.length);
      while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) cut -= 1;
      const chunk = bytes.subarray(0, cut);
      await connection.execute(
        `INSERT INTO database_backup_blobs (
          backup_id, chunk_index, chunk_size, chunk_sha256, chunk_data
        ) VALUES (?, ?, ?, ?, ?)`,
        [id, chunkIndex, chunk.length, createHash("sha256").update(chunk).digest("hex"), chunk],
      );
      chunkIndex += 1;
      textBuffer = bytes.subarray(cut).toString("utf8");
    }
  };

  try {
    await connection.beginTransaction();
    await connection.execute(
      `INSERT INTO database_backups (
        backup_id, format, version, created_at, size_bytes, checksum, status, table_counts, media_count
      ) VALUES (?, ?, ?, ?, 0, ?, 'building', '{}', 0)`,
      [id, BACKUP_FORMAT, BACKUP_VERSION, createdAt, "0".repeat(64)],
    );

    await writeText(`{"format":${jsonString(BACKUP_FORMAT)},"version":${BACKUP_VERSION},"id":${jsonString(id)},"createdAt":${jsonString(createdAt)},"tables":{`);

    for (const [tableIndex, table] of BACKUP_TABLES.entries()) {
      if (tableIndex) {
        await writeText(",");
        payloadHash.update(",");
      }
      const { createStatement, columns } = await readTableSchema(connection, table);
      payloadHash.update(jsonString(table));
      payloadHash.update(":{");
      payloadHash.update(`${jsonString("schema")}:`);
      canonicalHashWrite(payloadHash, createStatement);
      payloadHash.update(`,${jsonString("rows")}: [`.replace(": [", ":[" ));
      await writeText(`${jsonString(table)}:{\"schema\":${jsonString(createStatement)},\"rows\":[`);
      let rowCount = 0;
      let first = true;

      if (table === "media_assets") {
        for await (const rawRow of streamRows(connection, `SELECT * FROM \`${table}\``)) {
          const row = normalizeRow(rawRow, columns);
          validateMediaRow(row);
          if (!first) {
            await writeText(",");
            payloadHash.update(",");
          }
          await writeText(JSON.stringify(row));
          canonicalHashWrite(payloadHash, row);
          mediaAssetRows.push(row);
          rowCount += 1;
          first = false;
        }
      } else if (table === "media_asset_blobs") {
        const mediaById = new Map(mediaAssetRows.map((row) => [row.media_id, validateMediaRow(row)]));
        for (const mediaRow of mediaAssetRows) {
          const metadata = mediaById.get(mediaRow.media_id);
          const hash = createHash("sha256");
          const base64Chunks = [];
          let base64Carry = Buffer.alloc(0);
          for (let offset = 0; offset < metadata.byteLength; offset += TIDB_BACKUP_CHUNK_BYTES) {
            const length = Math.min(TIDB_BACKUP_CHUNK_BYTES, metadata.byteLength - offset);
            const chunk = await readMediaBlobChunk(connection, metadata.mediaId, offset, length);
            hash.update(chunk);
            const combined = base64Carry.length ? Buffer.concat([base64Carry, chunk]) : chunk;
            const completeLength = combined.length - (combined.length % 3);
            if (completeLength) base64Chunks.push(combined.subarray(0, completeLength).toString("base64"));
            base64Carry = Buffer.from(combined.subarray(completeLength));
          }
          if (base64Carry.length) base64Chunks.push(base64Carry.toString("base64"));
          if (hash.digest("hex") !== metadata.sha256) {
            throw backupError(`Media binary checksum mismatch for ${metadata.mediaId}.`);
          }
          const blobRow = {
            media_id: mediaRow.media_id,
            file_data: {
              encoding: "base64",
              byteLength: metadata.byteLength,
              sha256: metadata.sha256,
              data: base64Chunks.join(""),
            },
          };
          if (!first) {
            await writeText(",");
            payloadHash.update(",");
          }
          await writeText(JSON.stringify(blobRow));
          canonicalHashWrite(payloadHash, blobRow);
          rowCount += 1;
          first = false;
        }
      } else {
        for await (const rawRow of streamRows(connection, `SELECT * FROM \`${table}\``)) {
          const row = normalizeRow(rawRow, columns);
          if (!first) {
            await writeText(",");
            payloadHash.update(",");
          }
          await writeText(JSON.stringify(row));
          canonicalHashWrite(payloadHash, row);
          rowCount += 1;
          first = false;
        }
      }
      tableCounts[table] = rowCount;
      await writeText("]}");
      payloadHash.update("]}");
    }
    await writeText("}");
    payloadHash.update("}");
    payloadHash.update("}");
    const checksum = payloadHash.digest("hex");
    await writeText(`,"checksum":${jsonString(checksum)}}\n`);

    if (textBuffer) {
      const chunk = Buffer.from(textBuffer, "utf8");
      await connection.execute(
        `INSERT INTO database_backup_blobs (
          backup_id, chunk_index, chunk_size, chunk_sha256, chunk_data
        ) VALUES (?, ?, ?, ?, ?)`,
        [id, chunkIndex, chunk.length, createHash("sha256").update(chunk).digest("hex"), chunk],
      );
      chunkIndex += 1;
      textBuffer = "";
    }

    await connection.execute(
      `UPDATE database_backups
       SET size_bytes = ?, checksum = ?, status = 'ready',
           table_counts = ?, media_count = ?
       WHERE backup_id = ?`,
      [
        totalBytes,
        documentHash.digest("hex"),
        JSON.stringify(tableCounts),
        tableCounts.media_assets || 0,
        id,
      ],
    );
    await connection.commit();

    return {
      id,
      createdAt,
      version: BACKUP_VERSION,
      sizeBytes: totalBytes,
      tableCounts,
    };
  } catch (error) {
    await connection.rollback();
    await connection.execute("DELETE FROM database_backup_blobs WHERE backup_id = ?", [id]).catch(() => {});
    await connection.execute("DELETE FROM database_backups WHERE backup_id = ?", [id]).catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

async function readTiDBBackupChunks(pool, id) {
  if (typeof id !== "string" || !/^\d{8}T\d{6}-\d{3}Z-[0-9a-f-]{36}$/.test(id)) {
    const error = new Error("The requested database backup was not found.");
    error.status = 404;
    throw error;
  }
  const [backupRows] = await pool.execute(
    `SELECT backup_id, format, version, created_at, size_bytes, checksum, status, table_counts, media_count
     FROM database_backups WHERE backup_id = ? LIMIT 1`,
    [id],
  );
  if (!backupRows.length || backupRows[0].status !== "ready") {
    const error = new Error("The requested database backup was not found.");
    error.status = 404;
    throw error;
  }
  const metadata = backupRows[0];
  const [chunks] = await pool.execute(
    `SELECT chunk_index, chunk_size, chunk_sha256, chunk_data
     FROM database_backup_blobs
     WHERE backup_id = ?
     ORDER BY chunk_index`,
    [id],
  );
  return { metadata, chunks };
}

export async function listTiDBDatabaseBackups(pool) {
  const [rows] = await pool.execute(
    `SELECT backup_id, created_at, size_bytes
     FROM database_backups
     WHERE status = 'ready'
     ORDER BY created_at DESC`,
  );
  return rows.map((row) => ({
    id: row.backup_id,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
    sizeBytes: Number(row.size_bytes),
  }));
}

export async function readTiDBDatabaseBackup(pool, id) {
  const { metadata, chunks } = await readTiDBBackupChunks(pool, id);
  const parts = [];
  let size = 0;
  const aggregateHash = createHash("sha256");
  for (const chunk of chunks) {
    const bytes = Buffer.isBuffer(chunk.chunk_data) ? chunk.chunk_data : Buffer.from(chunk.chunk_data);
    if (bytes.length !== Number(chunk.chunk_size) ||
        createHash("sha256").update(bytes).digest("hex") !== chunk.chunk_sha256) {
      throw backupError("A database backup binary chunk failed integrity validation.");
    }
    aggregateHash.update(bytes);
    size += bytes.length;
    parts.push(bytes);
  }
  if (size !== Number(metadata.size_bytes) ||
      aggregateHash.digest("hex") !== metadata.checksum) {
    throw backupError("The database backup integrity check failed.");
  }
  let document;
  try {
    document = JSON.parse(Buffer.concat(parts, size).toString("utf8"));
  } catch {
    throw backupError("The database backup file is invalid.");
  }
  return validateBackupDocument(document, id);
}

export async function streamTiDBDatabaseBackup(pool, id, writeChunk) {
  if (typeof id !== "string" || !/^\d{8}T\d{6}-\d{3}Z-[0-9a-f-]{36}$/.test(id)) {
    throw backupError("The requested database backup was not found.", 404);
  }
  const [backupRows] = await pool.execute(
    `SELECT backup_id, size_bytes, checksum, status
     FROM database_backups WHERE backup_id = ? LIMIT 1`,
    [id],
  );
  if (!backupRows.length || backupRows[0].status !== "ready") {
    throw backupError("The requested database backup was not found.", 404);
  }
  const metadata = backupRows[0];
  const [chunks] = await pool.execute(
    `SELECT chunk_index, chunk_size, chunk_sha256
     FROM database_backup_blobs
     WHERE backup_id = ?
     ORDER BY chunk_index`,
    [id],
  );
  let size = 0;
  const aggregateHash = createHash("sha256");
  for (const descriptor of chunks) {
    const [dataRows] = await pool.execute(
      `SELECT chunk_data
       FROM database_backup_blobs
       WHERE backup_id = ? AND chunk_index = ? LIMIT 1`,
      [id, descriptor.chunk_index],
    );
    if (!dataRows.length) throw backupError("A database backup chunk is missing.");
    const bytes = Buffer.isBuffer(dataRows[0].chunk_data)
      ? dataRows[0].chunk_data
      : Buffer.from(dataRows[0].chunk_data);
    if (bytes.length !== Number(descriptor.chunk_size) ||
        createHash("sha256").update(bytes).digest("hex") !== descriptor.chunk_sha256) {
      throw backupError("A database backup binary chunk failed integrity validation.");
    }
    aggregateHash.update(bytes);
    size += bytes.length;
  }
  if (size !== Number(metadata.size_bytes) ||
      aggregateHash.digest("hex") !== metadata.checksum) {
    throw backupError("The database backup integrity check failed.");
  }
  for (const descriptor of chunks) {
    const [dataRows] = await pool.execute(
      `SELECT chunk_data
       FROM database_backup_blobs
       WHERE backup_id = ? AND chunk_index = ? LIMIT 1`,
      [id, descriptor.chunk_index],
    );
    if (!dataRows.length) throw backupError("A database backup chunk is missing.");
    const bytes = Buffer.isBuffer(dataRows[0].chunk_data)
      ? dataRows[0].chunk_data
      : Buffer.from(dataRows[0].chunk_data);
    await writeChunk(bytes);
  }
  return { id, sizeBytes: size };
}

export async function restoreTiDBDatabaseBackup(pool, id, confirmation) {
  if (confirmation !== `RESTORE ${id}`) {
    throw backupError(`Explicit confirmation must match "RESTORE ${id}".`);
  }
  const document = await readTiDBDatabaseBackup(pool, id);
  return restoreDatabaseBackupDocument(pool, document, {
    confirmation,
    id,
    retentionCount: getBackupRetentionCount(),
    createSafetyBackup: () => createTiDBDatabaseBackup(pool, {
      retentionCount: getBackupRetentionCount(),
    }),
  });
}
