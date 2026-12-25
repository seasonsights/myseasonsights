# SeasonSights Travel

A responsive travel landing page inspired by the supplied SeasonSights references. The React/Vite client reads tour content from the Express API and submits trip enquiries to it.

## Folder structure

```text
frontend/  # Customer-facing React and Vite application
backend/   # Express API, content store and travel data
admin/     # Standalone admin React/Vite application and documentation
```

## Requirements

- Node.js 20 or newer
- npm

## Run locally

```powershell
npm install
npm run dev
```

The development command selects available ports for the frontend, admin app and API, so it can run alongside other local projects. It prints the frontend URL and the admin path when started. The frontend Vite server proxies `/admin/`, `/api`, and media requests.

Use the printed `/admin/` URL to open the administration portal. To run only the admin app and API, use `npm run dev:admin`; it prints a separate admin URL. You can also `cd admin` and run `npm run dev` from there. The admin frontend, components, styles, and Vite config are all in `admin/`.

The root `.env` is used by the backend and both Vite apps. `VITE_API_BASE_URL` is a public, build-time API base (defaults to `/api`); never put credentials in a `VITE_` variable. For local Vite proxying, `API_PORT` is selected by the development scripts, or `API_PROXY_TARGET` can be set for a separately managed local API.

## Admin access and content

1. Copy `.env.example` to `.env`.
2. For a new TiDB-backed Admin account, set `ADMIN_LOGIN_ID` and a private `ADMIN_PASSWORD` of at least 12 characters for initial bootstrap.
3. Restart the development server and sign in at `/admin`, or use the account icon beside “Plan Your Trip”.

In PowerShell, run `Copy-Item .env.example .env` from the repository root, edit `.env`, then restart the server. Keep `.env` private; `.env.example` intentionally contains no password.

With TiDB configured, the first startup adds a nullable `login_id` column and a unique index to `admin_credentials`. It copies `ADMIN_LOGIN_ID` into an empty existing credential row without changing its password hash or salt. If the table has no credential row, the initial `ADMIN_LOGIN_ID` and `ADMIN_PASSWORD` are used once to create one. After verifying that the login ID is present in TiDB and signing in, remove both bootstrap variables from Vercel; they are not required at runtime. An existing credential row with a populated login ID is authoritative and is never overwritten by the environment.

Use **Profile** beside **Sign out** in the admin sidebar to change the TiDB-backed login ID, display name, and recovery email. Login IDs are unique in TiDB; a duplicate is rejected without changing the profile. Password changes require the current password and a new password of at least 12 characters, and preserve the database login ID. With TiDB disabled, local development retains its private ignored `backend/storage/admin-credentials.json` fallback and uses `ADMIN_LOGIN_ID`/`ADMIN_PASSWORD` only for initial local setup.

To connect TiDB, copy `.env.example` to `.env` and set `TIDB_HOST`, `TIDB_PORT`, `TIDB_USER`, `TIDB_PASSWORD`, and `TIDB_DATABASE` from TiDB Cloud's connection details. Keep the actual password only in the local `.env`; do not commit it or send it in chat. The backend requires a TLS connection and creates its content, lead, request-limit, and analytics tables when it starts. Destination and pilgrimage records also store `created_at`, `created_by`, `updated_at`, and `updated_by`; new and edited records are attributed to the signed-in Admin's profile name. Unchanged saves preserve existing audit values. Existing records keep unknown creation/modification actors as `NULL` until a corresponding record is edited; the backend does not invent historical audit data. Admin login failures are limited to five per IP per 15 minutes; public enquiries are limited to five per IP per 15 minutes, and identical enquiries with a name, phone, destination, and travel date are coalesced for 10 minutes. Rate-limit keys are HMACed and expired rows are cleaned up automatically. If the app is behind a reverse proxy, set `TRUST_PROXY_HOPS` to the exact number of trusted proxy hops, and ensure the backend is not directly reachable around that proxy.

## Database backups and restores

Authenticated Admins can create, list, and download TiDB backups from **Database backups** in the Admin sidebar. Version 3 is a versioned JSON format containing all rows and `SHOW CREATE TABLE` definitions for `destinations`, `pilgrimages`, `packages`, `regions`, `seasons`, `trip_prices`, `trip_media`, `site_content`, `hero_slides`, `leads`, `request_limits`, `analytics_events`, `media_assets`, and `media_asset_blobs`. Binary media is stored as canonical Base64 with its byte length and SHA-256; each BLOB is read in bounded chunks and verified against its media metadata. A document checksum is verified after creation and before download or restore. Backup files contain application records (including enquiry, analytics, and media data), never database credentials.

The default backup directory is `backend/storage/database-backups`, outside public/static folders and ignored by Git. Protect the backend host and its storage/ACLs accordingly. `DATABASE_BACKUP_RETENTION_COUNT` controls the number of backup files retained (1–1000, default 10); older backup files are pruned only after a newly created backup passes integrity verification. The format is capped at 512 MiB per backup, 40 MiB per serialized row, 25 MiB per media file, 256 MiB total media bytes, and 100,000 media records. These explicit limits bound backup and restore resource use.

Restore is never automatic. An Admin must choose a backup and enter its exact `RESTORE <backup-id>` confirmation. The backend validates the complete file, document checksum, table set, media lengths and SHA-256 checksums, and current table schemas before creating a verified safety backup and replacing records in one TiDB transaction. A schema mismatch, corrupt/incomplete BLOB, or safety-backup failure prevents the restore; restore errors roll back the transaction. Version 1 and version 2 backups do not contain media and never delete or overwrite the current media tables. Versions 1 and 2 remain restorable; v1 leaves analytics collected after its creation untouched. Backups made before email notification columns were added can also restore their lead records; notification statuses receive safe legacy defaults. Older destination and pilgrimage backups remain restorable; the audit values added later are initialized to `NULL`. `application_content` is not included or modified. Automatic scheduling is disabled; if scheduled backups are needed later, configure a trusted scheduler to call the authenticated backup API and protect its credentials rather than enabling an in-process timer.

The Phase 7 and Phase 8 architecture, verification, performance, security, and recovery details are documented in [docs/phase7-8-final-verification.md](docs/phase7-8-final-verification.md).

Vercel preparation and routing details are documented in [docs/vercel-stage3-5.md](docs/vercel-stage3-5.md).

## SEO configuration

The public frontend updates document titles, descriptions, canonical URLs, Open Graph/Twitter metadata and JSON-LD from CMS and relational database content. Destination and pilgrimage metadata is generated from each published trip name, overview, image and state; region and season metadata uses their published names and descriptions. Static page metadata uses the existing branding and page-copy records. CMS edits trigger an immediate public content refresh and metadata recalculation.

Set `PUBLIC_SITE_URL` on the backend and `VITE_PUBLIC_SITE_URL` in the Vite build to the exact public HTTPS origin (for example `https://www.example.com`) before future production builds. Both values must remain origin-only, without a path. Local development uses the request origin or browser origin as a fallback.

The backend publishes `GET /sitemap.xml` and `GET /robots.txt`. The sitemap includes main pages and database-published destination, pilgrimage, region and season URLs, plus valid internal package links. `/admin/`, `/api/admin/` and invalid public routes are excluded or marked as no-index. Private API paths receive `X-Robots-Tag: noindex, nofollow`; the Admin HTML also includes a noindex robots meta tag.

## Performance behavior

The public app loads its content through one `GET /api/public-content` call instead of separate collection requests. Public API responses use ETags and revalidation; relational content/reference data is held in the backend for up to 10 seconds, and Admin saves refresh the in-memory content immediately. Admin content writes use transaction-safe batches of up to 50 rows per TiDB statement and return the committed content without re-reading every table. The Admin portal initializes from one authenticated `GET /api/admin/portal-data` request; Admin and lead responses are always `no-store`.

The public Admin sign-in modal is code-split and downloaded only when opened; the Admin application itself remains a separate build. Below-the-fold images are lazy-loaded, the active hero image is eager/high-priority, and Unsplash images expose responsive `srcset` candidates. Production bundles are tree-shaken by Vite; review `npm run build` and `npm run build:admin` output when adding dependencies. No automatic external image optimization or deployment CDN is configured.

## Analytics and visitor privacy

The public app posts a page-view event asynchronously to `POST /api/analytics/page-view`; a failed analytics request does not block navigation or content loading. Browser-local random IDs distinguish anonymous visitors (`localStorage`) and tabs/sessions (`sessionStorage`). The backend stores only keyed HMAC hashes of those IDs, using the configured `RATE_LIMIT_SECRET` (or the TiDB password for local TiDB development), not the raw identifiers. Keep the production `RATE_LIMIT_SECRET` stable: rotating it will cause returning browsers to appear as new unique visitors.

Events include the public pathname, current document title, referrer origin only, device category based on viewport width, server timestamp, and a known destination ID for trip-detail views. Date filters and chart buckets use UTC. URL query strings, hashes, IP addresses, user agents, lead data, and form fields are not stored. Client event IDs and a TiDB primary key make retries idempotent; public event ingestion is rate-limited. Admin analytics APIs require an authenticated session and return aggregate counts only. Without TiDB, development/test uses an in-memory store; production reports analytics storage unavailable rather than persisting events locally.

The `analytics_events` table is included in new database backup version 2 and version 3 files. No event-retention or automatic purge policy is configured, so operators should decide a retention period and include analytics tracking in the site's privacy notice before production use. Rotating the HMAC secret also resets unique-visitor continuity.

## Local production preparation (no deployment)

This project is prepared locally for a future deployment; it has not been deployed or hosted. Before building a production frontend, set `VITE_API_BASE_URL` to the API base including `/api`. Prefer serving the frontend and API on the same origin through a reverse proxy: uploaded image/media paths are relative URLs. The Vite `API_PROXY_TARGET` setting is only for local development proxies.

The backend loads the root `.env` using `dotenv`. It reads `PORT` (default `4000`), and TiDB credentials only in backend code; the TiDB pool uses verified TLS (`rejectUnauthorized: true`). Production startup requires TiDB configuration, `NODE_ENV=production`, `CORS_ALLOWED_ORIGINS` containing exact HTTPS frontend origins (comma-separated, with no paths or wildcards), and a private `RATE_LIMIT_SECRET` of at least 32 characters. Admin password-reset links also require `PUBLIC_SITE_URL` to match one of the allowed HTTPS origins. Set `TRUST_PROXY_HOPS` only to the exact number of trusted reverse proxies. Keep the API unreachable except through that proxy.

The API health endpoint, `GET /api/health`, reports service/storage status without credentials and pings TiDB when configured. The backend handles `SIGINT`/`SIGTERM` by stopping new HTTP work and closing its TiDB pool during local execution. In TiDB-enabled production/serverless execution, Admin sessions are stored as SHA-256 token hashes in `admin_sessions` with server-side expiration and revocation, so sessions remain valid across independent application instances. HTTPS must terminate at the public edge; the API adds HSTS on secure production requests plus CSP, Referrer-Policy, and frame protections. The static frontend host must independently apply suitable security headers to its HTML responses.

Vite's development server returns the SPA entry point for unknown paths, so its HTTP 200 response is not a production 404 check. When choosing a static frontend host, configure the app-route fallback while ensuring unknown routes ultimately return HTTP 404; the client also renders a no-index not-found page.

`.gitignore` excludes `.env` files (except the safe `.env.example` template), credential storage, `node_modules`, build outputs, uploads, and common private-key files. Review this before adding deployment-specific secrets or generated artifacts.

On the first TiDB startup, the backend imports `backend/storage/content.json` into `application_content` if that table has no content row. The relational tables are now the primary source for website content and Admin edits; `application_content` remains an untouched backup. Enquiries are stored in the `leads` table. Admin login IDs, password hashes/salts, profile fields, and one-time reset state are stored in the private `admin_credentials` table; no plaintext password or reset token is stored. Without TiDB settings, local development continues using the JSON content file and in-memory enquiries. New authenticated JPEG, PNG, WebP, MP4 and WebM uploads (up to 25 MB) are stored in the TiDB `media_assets` and `media_asset_blobs` tables while retaining their `/uploads/<filename>` URLs. Public media requests check TiDB first, stream bounded BLOB chunks, support byte ranges and `HEAD`, then fall back to `frontend/public/uploads` for legacy files. UUID-named media uses immutable caching. Upload requests fail if TiDB is unavailable; new uploads do not fall back to disk. Version 3 backups include media using validated Base64 encoding; older v1/v2 backups contain no media and restoring them leaves current media untouched.

To migrate the existing upload directory without changing its URLs or local files, run `npm run migrate:media`. The command requires the 13-file, 3,562,216-byte source inventory, detects MIME types from file signatures, writes a reference/checksum manifest to `backend/media-migration-manifest.json`, then inserts each metadata/BLOB pair transactionally. It preflights existing URL keys, skips only matching checksums and lengths, stops on conflicts, and verifies stored bytes against each source. It does not update content JSON or remove source files. Re-running is safe: matching assets are verified and skipped. Keep the local uploads directory; it remains the compatibility fallback for legacy files.

To migrate `application_content.content_json` into relational tables, run `node backend/migrateRelational.js` from the repository root. It migrates `destinations`, `pilgrimages`, `packages`, `regions`, `seasons`, `trip_prices`, `trip_media`, `site_content`, and `hero_slides`, and seeds the API state/attraction catalogs into reserved `site_content` rows. It does not change the source JSON or migrate/overwrite `leads`. Once relational content exists, rerunning the command safely skips the backup rather than overwriting newer edits. Existing public/Admin API response shapes remain unchanged. Admin credentials are stored as hashes in TiDB when configured, with the private ignored password-hash file retained for local development.

The public site reads website content, including state and attraction catalogs, from relational TiDB APIs. `/api/admin/leads` is available to authenticated Admin sessions for viewing saved enquiries. Production startup requires TiDB configuration; JSON and `data.js` defaults are restricted to local development.

The Admin **Packages & pages** section manages homepage packages, regions and seasons with create, edit and delete controls. **Website copy** edits the public branding, navigation labels, section headings, promotional text, shared feature cards and month-to-season search mapping. These settings use the existing authenticated `PUT /api/admin/content` API and `site_content` records; missing initial CMS records are seeded once without replacing existing edits or changing `application_content`. Saved changes are broadcast to open public-site tabs so they reload the current TiDB content.

The Contact admin page manages the public email, WhatsApp number and Instagram URL. Trip forms default to WhatsApp; choosing a channel opens a pre-filled WhatsApp or email draft, which the visitor must send from that app.

## Enquiry email and WhatsApp

The public trip form has an optional customer email field. After an enquiry is saved to TiDB (or the local development store), the backend independently sends an administrator notification and, when a valid customer email was provided, an acknowledgement. SMTP is configured only in the backend `.env` using `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `EMAIL_FROM`, and `ADMIN_NOTIFICATION_EMAIL`. Copy the safe placeholders from `.env.example`, replace them with credentials from your SMTP provider, and never put SMTP values in a `VITE_` variable or commit them. For providers that require it, use a provider-issued app password rather than an account password. If an app password has been pasted into a chat or other shared system, revoke it and use a newly generated value directly in the ignored local `.env`.

Email failures do not undo a saved enquiry or change the existing `POST /api/leads` response. The Admin **Trip enquiries** table shows each recipient's delivery status; an authenticated Admin can retry failed or unconfigured delivery. Successful recipients are not resent by that retry. Only a safe provider error code is stored with the enquiry; provider messages and credentials are not exposed in the Admin UI.

The Admin profile dialog lets the authenticated Admin manage the database login ID, display name, and recovery email. With TiDB configured, all are stored on the existing `admin_credentials` row; local development keeps them in the private ignored Admin credential file. Password-reset requests are rate-limited and sent to this saved profile email (or the optional `ADMIN_EMAIL` bootstrap value), never to `EMAIL_FROM` or `ADMIN_NOTIFICATION_EMAIL`. The recovery email must be valid and different from the sender address; the backend refuses to send a reset email if it is missing or matches `EMAIL_FROM`. Reset links are single-use and expire after 30 minutes. Production reset links are based on `PUBLIC_SITE_URL`. Password changes preserve the TiDB login ID and store only the scrypt hash/salt; a SHA-256 hash of any active temporary token is kept in `admin_credentials`. Once the initial credential has been created or migrated and verified, `ADMIN_LOGIN_ID` and `ADMIN_PASSWORD` can be removed from Vercel. A reset revokes existing Admin sessions. SMTP credentials and a valid Admin profile email must be configured before email reset can be used.

WhatsApp remains a user-initiated official click-to-chat draft using the business number configured in the Admin Contact page. No automated WhatsApp messages are sent. The visitor must review and send the generated message in WhatsApp (or send the email draft in their mail app).

## Other commands

- `npm run build` — create a production customer frontend build in `frontend/dist`
- `npm run build:admin` — create a production admin build in `admin/dist`
- `npm run test:pricing` — verify group-price and discount calculations
- `npm run test:enquiry` — verify mocked email delivery, retry behavior and WhatsApp links
- `npm run test:admin-reset` — verify reset-token lifecycle and TiDB credential storage behavior
- `npm run test:security` — run backend security regression tests
- `npm test` — run all existing and security tests
- `npm start` — start the API server

## API

- `GET /api/health`
- `GET /api/packages`
- `GET /api/destinations` (optional `season`, `region`, `state`, and `search` query parameters)
- `GET /api/pilgrimages`
- `GET /api/regions`
- `GET /api/seasons`
- `GET /api/states`
- `GET /api/attractions`
- `GET /api/site-content`
- `POST /api/leads` — validates and accepts a trip enquiry, including configured custom fields

The initial tour content and state-wise attraction catalog are defined in `backend/data.js` for local initialization. Production requires TiDB, and enquiries are stored in its `leads` table. Destination photography is loaded from Unsplash URLs. Trip enquiries first show a review dialog; confirmation opens a pre-filled WhatsApp or email draft, which the visitor must send from that app.

The home-page region cards and admin hero selectors use four regional pages: North, East, West and South India. State/UT assignments are normalized to these four regions; older directional region URLs continue to resolve to their matching new page. Season cards open `/seasons/:id` pages with matching recommendations and state filters; Spiritual Journeys filters pilgrimage packages by state.

Admin can set separate total prices and 0–100% discounts in 10% steps for each standard group size of 1–5 travellers, plus per-person rates and discounts for Office, Family, and Bachelor trips on each destination or pilgrimage. The frontend shows the original price struck through, the discounted price, and the discount percentage only when that selected rate has a discount. The trip detail modal lets customers enter a manual headcount for those trip types and calculates the total from the discounted per-person rate. Unconfigured prices show “Price on request” instead of reusing another rate.

The pilgrimage shrine photos in `frontend/public/images` are local Wikimedia Commons files:

- Kedarnath Temple — Shaq774, public domain: [source](https://commons.wikimedia.org/wiki/File:Kedarnath_Temple.jpg)
- Vaishno Devi Bhawan — Raulcaeser, CC BY-SA 3.0: [source](https://commons.wikimedia.org/wiki/File:Vaishno_Devi_Bhawan.jpg)
- Ram Mandir, Ayodhya — Prime Minister's Office, Government of India, GODL-India: [source](https://commons.wikimedia.org/wiki/File:Ram_Mandir,_Ayodhya.png)
- Radha Rani Temple, Barsana — Kridha20, CC BY-SA 4.0: [source](https://commons.wikimedia.org/wiki/File:Radharani_Temple_Barsana.jpg) and [second photo](https://commons.wikimedia.org/wiki/File:Radharani_Temple_Barsana_2.jpg)
- Hawa Mahal, Jaipur — Shupna, CC BY 4.0: [source](https://commons.wikimedia.org/wiki/File:Hawa_Mahal_Jaipur_front_view.jpg)
- Udaipur City Palace & Lake Pichola — Jakub Hałun, CC BY-SA 4.0: [source](https://commons.wikimedia.org/wiki/File:20191207_City_Palace,_Mohan_Temple_and_Lake_Pichola,_Udaipur,_1523_7262.jpg)
- Jodhpur Blue City — Vyacheslav Argenberg, CC BY 4.0: [source](https://commons.wikimedia.org/wiki/File:Jodhpur,_India,_Blue_City.jpg)
- Jaisalmer Golden Fort — Vijainder K Thakur, CC BY-SA 3.0: [source](https://commons.wikimedia.org/wiki/File:Jaisalmer_Fort_(Sonar_Qila_or_Golden_Fort)_Viewed_from_the_North_at_Sunrise.jpg)
