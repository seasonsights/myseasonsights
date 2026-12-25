# Phase 7 and Phase 8 Final Verification

## Media storage architecture

New uploads are stored in TiDB in `media_assets` and `media_asset_blobs`.

- `media_assets` contains the media ID, unique URL key, filename, MIME type, media type, byte length, SHA-256 checksum, and creation timestamp.
- `media_asset_blobs` contains the media ID and `LONGBLOB` binary data.
- Public URLs remain `/uploads/<filename>`.
- Public media delivery checks TiDB first and falls back to `frontend/public/uploads` only when no TiDB metadata exists.
- TiDB metadata lookup does not return the BLOB. BLOB retrieval uses parameterized `SUBSTRING` queries in bounded chunks.
- `DestinationMedia` remains separate and was not modified.

## Upload workflow

Authenticated Admin uploads are handled by `POST /api/admin/uploads`.

1. Express limits the raw request body to 25 MB.
2. The backend validates the declared MIME type.
3. The backend validates file signatures for JPEG, PNG, WebP, MP4, and WebM.
4. UUID-based filenames preserve the existing `/uploads/<filename>` URL contract.
5. Metadata and binary data are inserted transactionally in TiDB.
6. Upload success is returned only after TiDB commit succeeds.
7. New uploads do not fall back to local filesystem storage.

## Public retrieval workflow

The public route validates the filename, queries TiDB by URL key, and streams a bounded BLOB chunk for the requested range. It supports GET, HEAD, byte ranges, `206 Partial Content`, immutable caching for UUID filenames, `404` for missing media, `400` for invalid names, and `416` for unsatisfiable ranges.

Filesystem fallback remains available for legacy files. Database lookup failures do not fall back silently to disk.

## Migration process

The existing 13 files were migrated without changing filenames or content JSON. Migration is idempotent and transactional, verifies checksums and lengths before accepting data, and never deletes or moves source files. The migration inventory is recorded in `backend/media-migration-manifest.json`.

## Backup v3

Version 3 includes the complete existing relational table set plus `media_assets` and `media_asset_blobs`.

- Metadata and BLOB bytes are included.
- BLOBs use canonical Base64 in the JSON backup.
- Each media record includes byte length and SHA-256.
- BLOB reads use bounded chunks.
- The complete backup is checksum-verified.
- The complete schema, media metadata, lengths, and checksums are validated before restore.
- Restore uses a transaction and creates a safety backup first.
- v1/v2 backups remain readable and restoring them does not replace or delete current media tables.

Backup limits:

- 512 MiB per backup file.
- 40 MiB per serialized row.
- 25 MiB per media file.
- 256 MiB total media bytes.
- 100,000 media records.

## Restore process

An Admin must enter the exact `RESTORE <backup-id>` confirmation. The backend validates the complete document and live schemas, creates a safety backup, and restores included tables in a transaction. Corrupt, incomplete, mismatched, or schema-incompatible backups stop before table mutation. Restore failures roll back the transaction.

## Security controls

- Admin sessions and protected API routes require authentication.
- TiDB-enabled production stores only SHA-256 hashes of Admin session tokens in `admin_sessions`.
- Session validation, logout, password change, and password reset use TiDB-backed expiration/revocation.
- Admin login attempts are rate-limited.
- Public lead submissions and password reset operations use bounded rate limits.
- Upload MIME and file signatures are validated.
- Upload requests are limited to 25 MB.
- Filenames reject traversal and invalid forms.
- TiDB media queries use parameterized statements.
- Backup restore requires Admin authorization and exact confirmation.
- API and backup errors avoid returning database credentials or internal database details.
- CORS is allowlist-based when configured.
- Production configuration requires one backend instance and a private rate-limit secret.

The Phase 7 read-only security review found no high-confidence vulnerabilities. Automated security tests passed.

## Phase 7 performance measurements

Measurements were taken on the local application process against the isolated database named `seasonsights`.

| Check | Result |
|---|---|
| JPG full retrieval | 736.60 ms |
| MP4 full retrieval | 1394.77 ms |
| MP4 Range `bytes=0-63` | 364.78 ms |
| MP4 HEAD | 151.88 ms |
| Filesystem fallback probe | 146.01 ms |
| 20 concurrent JPG retrievals | 1593.54 ms average; 1256.68 ms minimum; 1839.46 ms maximum |
| Backup v3 creation | 9377.44 ms; backup size 4,893,900 bytes |

These are local single-process measurements, not production benchmarks. Exact results vary with TiDB cluster distance, network latency, host capacity, concurrent load, and local filesystem performance.

## Environment variables

Backend and build configuration names include:

- `ADMIN_LOGIN_ID` (one-time TiDB migration/backfill or bootstrap; not needed after login ID is stored)
- `ADMIN_PASSWORD` (one-time initial TiDB credential bootstrap; not needed when a credential row exists)
- `ADMIN_NAME`
- `ADMIN_EMAIL`
- `PORT`
- `TIDB_HOST`
- `TIDB_PORT`
- `TIDB_USER`
- `TIDB_PASSWORD`
- `TIDB_DATABASE`
- `TIDB_CONNECTION_LIMIT`
- `SMTP_HOST`
- `SMTP_PORT`
- `SMTP_SECURE`
- `SMTP_USER`
- `SMTP_PASSWORD`
- `EMAIL_FROM`
- `ADMIN_NOTIFICATION_EMAIL`
- `DATABASE_BACKUP_RETENTION_COUNT`
- `CORS_ALLOWED_ORIGINS`
- `BACKEND_INSTANCE_COUNT`
- `RATE_LIMIT_SECRET`
- `TRUST_PROXY_HOPS`
- `PUBLIC_SITE_URL`
- `VITE_API_BASE_URL`
- `VITE_PUBLIC_SITE_URL`
- `API_PROXY_TARGET`
- `ADMIN_PROXY_TARGET`
- `FRONTEND_PORT`
- `ADMIN_PORT`
- `API_PORT`

Values must remain secret and outside source control. Use `.env.example` for placeholders only.

## Local setup and testing

1. Copy `.env.example` to `.env` and configure the local or isolated TiDB test database.
2. Rotate and use a dedicated local Admin credential; never reuse an exposed credential.
3. Start the Admin environment with `npm run dev:admin`.
4. Start the public frontend with `npm run dev:frontend`.
5. Run `npm run test:media`, `npm run test:security`, `npm run test:backup`, and `npm test`.
6. Build with `npm run build` and `npm run build:admin`.

## Known limitations

- Local development sessions remain process-local; TiDB-enabled production/serverless sessions use `admin_sessions`.
- Backup creation/read/restore currently uses in-memory JSON parsing and file reads. Backup limits bound total and row sizes.
- Live restore tests require a separately identified isolated TiDB database.
- Browser-only visual checks require an interactive browser session.
- Local performance measurements do not establish production capacity.

## Recovery procedures

For a corrupted or failed restore:

1. Do not retry with a conflicting record silently.
2. Keep the existing safety backup and original filesystem uploads intact.
3. Restore the safety backup only with an authorized Admin session.
4. Use v1/v2 backups only as expected; they do not contain media.
5. Verify media checksums and byte lengths after every recovery.
