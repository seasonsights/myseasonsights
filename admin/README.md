# SeasonSights Admin Portal

The standalone admin application (React/Vite entry point, components, styles and config) lives in this folder. After installing dependencies from the repository root, run `npm run dev` from this folder; it starts the admin Vite app and API on available ports and prints the admin URL. The equivalent root command is `npm run dev:admin`. Root `npm run dev` also starts the customer frontend and routes `/admin/` to this app.

## Sign in

Configure `ADMIN_LOGIN_ID` and `ADMIN_PASSWORD` in the repository-root `.env` file. The password must be at least 12 characters. From the repository root, run `Copy-Item .env.example .env`, edit `.env`, and restart the API; do not commit `.env`. The API loads this file from the repository root even when launched with the working directory set to `backend/`.

The dashboard is protected by an HTTP-only, same-site session cookie. Sign-in attempts are temporarily locked after repeated failures.

## Content

The portal manages homepage, domestic, pilgrimage, About, Contact, North, East, West and South regional, and seasonal hero slides, along with package cards and trip content. Region and season redirect pages are selectable from Hero sections. Public hero images advance every 10 seconds; videos play through to their end before advancing. Unsplash hero images request responsive sizes up to 3840 pixels at higher quality. Uploaded media retains its original resolution, so sharpness depends on the source file. The Contact page editor also manages the public email, WhatsApp number and Instagram URL used by the customer-facing contact page and forms. Forms open a pre-filled draft in the selected app; the visitor must send it there. State filters use the India state/UT catalog; pilgrimage attraction choices use the local state-wise catalog.

Destination and pilgrimage editors support total package prices and a 0–100% discount dropdown in 10% steps for each standard group size of 1–5 travellers, plus per-person rates and discounts for Office, Family, and Bachelor trips. Existing single prices are retained as the 1-person total; unconfigured rates remain “Price on request”. Customers enter a manual headcount for these trip types and the frontend calculates the discounted rate × people. Public cards and trip details show the original price struck through, the discounted price, and the discount percentage only when that selected rate has a discount. Trip duration is selected from preset dropdowns. Saving a destination or pilgrimage in its editor publishes it immediately and shows a named success message; other inline page edits use the save button on that same admin section. An already-open public page refreshes its content when it becomes active again.

The Contact section includes a form-field manager for the public trip enquiry form. Admins can add text, date, and option-list fields, edit labels and options, mark fields required, hide them, or remove them. Form submissions are reviewed in a confirmation dialog before a pre-filled WhatsApp or email draft is opened.

Content is persisted in `backend/storage/content.json` behind the Express content-store interface. Media uploads are validated and saved under `frontend/public/uploads`; `/images` and `/uploads` are served by the API to both Vite apps. Runtime content and uploads are ignored by Git. The content store can be replaced with a database adapter later without coupling the admin app to storage details.
