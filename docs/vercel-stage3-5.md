# Vercel Stage 3-5 Preparation

## Deployment architecture

One Vercel project serves:

- Public React/Vite application at `/`
- Admin React/Vite application at `/admin/`
- Express API through `api/index.js`
- Existing `/uploads/*` media URLs through the TiDB-first API handler
- `/images/*` static Vite assets
- `/robots.txt` and `/sitemap.xml` through Express

The public and Admin builds are combined into `dist` by `npm run build:vercel`.

## Serverless entry

`backend/index.js` creates the Express app and starts an HTTP listener only when `VERCEL` is not set. `api/index.js` exports the Express app as the Vercel Serverless Function.

The TiDB pool is initialized once per warm process and table initialization is idempotent.

## Public page loading

The public app renders its header, preloaded local JPEG logo, hero copy, and collection loading indicators before `/api/public-content` completes. Pending trip collections display a loading state rather than a zero-trip count; loaded API content replaces the temporary hero and collection state.

The logo preload and default branding use the existing `frontend/public/images/season-sights-logo.jpeg` asset. Hero image elements use a local gradient behind the image while it loads. Public API ETag revalidation and the existing short in-process content cache are unchanged.

TiDB relational content reads now run concurrently, and startup reloads the content only when migration or default seeding actually changed rows. This reduces serial database work without adding a longer-lived client cache. Direct public routes continue to serve the same Vite SPA entry.

The deployed site was observed returning `/api/public-content` in about 2.4–2.5 seconds during the investigation; Vercel function logs were not available, so cold-start variability and the reported ~10-second cases were not independently confirmed. No production deployment or database changes were made for this optimization.

## Admin sessions

The `admin_sessions` table is initialized by the existing TiDB startup migration.

- Session tokens are cryptographically random.
- Only SHA-256 token hashes are persisted.
- Expired or revoked sessions fail validation.
- Logout revokes one session.
- Password changes and resets revoke all sessions.
- Local development still has a process-local fallback.
- TiDB-enabled Serverless requests use shared TiDB sessions.

## TiDB-managed Admin credentials

The `admin_credentials` migration adds nullable `login_id VARCHAR(120)` and a unique index. On startup, if `ADMIN_LOGIN_ID` is set, it is copied with a parameterized update only into the existing `id = 1` row when that field is null or blank. A populated database login ID is never overwritten. The migration is additive and idempotent; it does not change existing password hashes, salts, reset state, or sessions. The unique index rejects duplicate IDs according to the TiDB column collation.

When no credential row exists, the first TiDB startup can bootstrap one from both `ADMIN_LOGIN_ID` and a valid `ADMIN_PASSWORD`; only the generated scrypt salt/hash and login ID are stored. Once an existing credential has its login ID populated and login is verified, both variables can be removed from Vercel. They are not needed for TiDB-backed runtime login. `ADMIN_PASSWORD` is not used as a TiDB login fallback. Without TiDB, the local development credential-file behavior remains available.

Login reads the login ID and password hash from TiDB for each attempt. The authenticated profile API can change `login_id`, display name, and recovery email; database uniqueness failures return HTTP 409 and invalid/missing login IDs return HTTP 400. Password changes preserve the current database login ID. Credential responses never include password hashes or salts.

The live migration was tested against the isolated database named `seasonsights`; the disposable test session was deleted.

## Media

New uploads remain raw 25 MB requests stored in `media_assets` and `media_asset_blobs`. UUID filenames, MIME validation, signature validation, authentication, SHA-256, and URL response shapes are unchanged.

The 13 existing files under `frontend/public/uploads` are explicitly re-included in Git and deployment output. TiDB remains first for `/uploads/<filename>`; the Express fallback remains available for packaged legacy files.

Vercel request-body limits and function limits remain plan-dependent and must be confirmed in the selected Vercel account. The application does not silently reduce the 25 MB contract.

## Chunked media uploads

The Admin UI now keeps the existing direct-upload route as a compatibility fallback and sends new files through TiDB-backed chunk sessions.

### Request contract

- `POST /api/admin/uploads/init` creates a session and returns `uploadId`, 2 MiB `chunkSize`, chunk count, final URL, and MIME type.
- `POST /api/admin/uploads/chunk` stores one Base64 JSON chunk in `media_upload_chunks`.
- `POST /api/admin/uploads/complete` verifies all chunks and file SHA-256, validates the file signature, inserts `media_assets` and `media_asset_blobs`, then marks the session complete.
- `DELETE /api/admin/uploads/:uploadId` cancels and removes session chunks.

Each chunk HTTP body is approximately 2 MiB plus Base64 and JSON overhead, below Vercel's 4.5 MiB request limit. The existing direct 25 MB route remains available for compatible callers and local development.

### Chunk tables

- `media_upload_sessions`
  - upload ID, media ID, URL key, filename, MIME/media type
  - byte length, chunk size/count, received bytes/chunks
  - expected and final SHA-256 state
  - status, result URL, timestamps, expiry
- `media_upload_chunks`
  - upload ID, ordered chunk index
  - chunk byte length and SHA-256
  - `LONGBLOB` chunk data

Chunk retries are idempotent only when the same index and checksum are reused. Conflicting data for an existing index is rejected. Completion is idempotent for a completed session. Abandoned and expired sessions and chunks are cleaned lazily during upload initialization and cancellation.

### Integrity and failure handling

- Each chunk is decoded and validated against its index, declared size, and SHA-256.
- Completion verifies every chunk byte length and SHA-256.
- The assembled file length and SHA-256 must match the complete upload.
- The file signature is validated before metadata/BLOB insertion.
- Final media metadata and BLOB insertion occur in one TiDB transaction.
- Retry and duplicate prevention preserve the existing URL contract.

## Backup/restore blocker

TiDB-backed backup and restore is now implemented for Serverless execution. The existing local-filesystem implementation remains available for local development and backward compatibility.

### TiDB-only backup design

- `database_backups`
  - backup ID, format, version, created timestamp
  - size, document checksum, status
  - table counts and media count
- `database_backup_blobs`
  - backup ID
  - ordered chunk index
  - chunk size and SHA-256
  - `LONGBLOB` JSON backup bytes

Creation snapshots relational and media tables in 256 KiB JSON/text chunks. It stores chunks transactionally, marks the backup ready only after all chunks and metadata are committed, and rejects files above 512 MiB.

Downloads stream each TiDB chunk and validate each chunk length/SHA-256. Document reads also parse and validate the existing v1/v2/v3 JSON document checksum and table set.

Restore validates the complete document and live schemas before mutation. A TiDB safety backup is created first. Restore transactionally deletes/restores included tables and rolls back on failure. v1/v2 backups remain readable and do not include or overwrite media tables.

No external storage provider is used.

### Live isolated verification

The TiDB-backed backup implementation was verified against the isolated database `seasonsights`:

- Backup creation passed.
- Backup listing passed.
- Bounded chunk reads and document checksum validation passed.
- Media metadata and BLOB data were included.
- Restore passed with a TiDB safety backup.
- Controlled test backups were removed only after verification.
- Existing older backup rows were not deleted.

## Build and routing

Root scripts:

- `npm run build:vercel`
- `npm run build`
- `npm run build:admin`

`dist` contains the public Vite build and `dist/admin` contains the Admin Vite build.

`vercel.json` routes:

- `/api/*` to the Express function
- `/uploads/*` to the TiDB-first Express function
- `/robots.txt` and `/sitemap.xml` to Express
- `/admin/*` to the Admin SPA
- `/domestic`, `/pilgrimage`, `/about`, `/contact`, `/regions/*`, and `/seasons/*` to the public SPA

`api/index.js` includes the packaged legacy upload directory in the function bundle.

## Preview deployment status

A Vercel project named `my-seasonsights` was created and linked, and Preview environment variables were configured without secret values in source code or logs.

No Preview deployment URL was created because Vercel requires a new project to receive its first deployment as Production. The accidental first deployment was removed with explicit approval, and verification found no remaining deployments or custom domains.

No Production deployment or custom domain remains. `seasonsights.com` and `www.seasonsights.com` were not connected or changed.

## Environment variables

Backend:

- `TIDB_HOST`
- `TIDB_PORT`
- `TIDB_USER`
- `TIDB_PASSWORD`
- `TIDB_DATABASE`
- `TIDB_CONNECTION_LIMIT`
- `ADMIN_LOGIN_ID` (one-time migration/backfill or initial bootstrap only; remove after verifying the TiDB row)
- `ADMIN_PASSWORD` (one-time initial TiDB credential bootstrap only; remove after verifying login)
- `ADMIN_NAME`
- `ADMIN_EMAIL`
- `ADMIN_CREDENTIAL_PATH`
- `CORS_ALLOWED_ORIGINS`
- `BACKEND_INSTANCE_COUNT`
- `RATE_LIMIT_SECRET`
- `TRUST_PROXY_HOPS`
- `PUBLIC_SITE_URL`
- `SMTP_HOST`
- `SMTP_PORT`
- `SMTP_SECURE`
- `SMTP_USER`
- `SMTP_PASSWORD`
- `EMAIL_FROM`
- `ADMIN_NOTIFICATION_EMAIL`
- `DATABASE_BACKUP_RETENTION_COUNT`
- `NODE_ENV`
- `PORT`

Public/Admin build variables:

- `VITE_API_BASE_URL`
- `VITE_PUBLIC_SITE_URL`

Local-only development variables:

- `API_PROXY_TARGET`
- `ADMIN_PROXY_TARGET`
- `FRONTEND_PORT`
- `ADMIN_PORT`
- `API_PORT`

No secret values belong in source, frontend bundles, or `vercel.json`.
