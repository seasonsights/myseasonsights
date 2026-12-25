import { useEffect, useMemo, useState } from "react";
import {
  ArrowUpRight,
  Activity,
  Check,
  ClipboardList,
  Compass,
  Database,
  Download,
  Eye,
  Flower2,
  ImagePlus,
  LayoutDashboard,
  Layers3,
  LogOut,
  Map,
  Pencil,
  Phone,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  TextCursorInput,
  Trash2,
  Upload,
  UserRound,
  X,
} from "lucide-react";
import "./admin.css";
import { AdminLoginForm } from "./AdminLoginModal.jsx";
import { downloadFile, requestJson } from "./api.js";
import { getHeroVideoPlatformLabel, parseHeroVideoUrl } from "../../shared/heroVideo.js";

const API_BASE = "/api";
const CHUNKED_UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024;

async function calculateFileSha256(file) {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function bytesToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

async function retryChunkedRequest(operation, attempts = 3) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt + 1 < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
      }
    }
  }
  throw lastError;
}
const emptyHero = {
  mediaType: "image",
  src: "",
  alt: "",
  eyebrow: "",
  title: "",
  copy: "",
};
const groupPriceOptions = [
  ["1", "1 person total"],
  ["2", "2 people total"],
  ["3", "3 people total"],
  ["4", "4 people total"],
  ["5", "5 people total"],
];
const tripTypePriceOptions = [
  ["office", "Office trip · per person"],
  ["family", "Family trip · per person"],
  ["bachelor", "Bachelor trip · per person"],
];
const discountPercentOptions = Array.from({ length: 11 }, (_, index) => index * 10);
const destinationDurations = ["3N / 4D", "4N / 5D", "5N / 6D", "6N / 7D", "7N / 8D"];
const pilgrimageDurations = ["3N / 4D", "5N / 6D", "6N / 7D", "7N / 8D", "10N / 11D"];

function getGroupPriceDraft(trip) {
  const savedPrices = trip.groupPrices && typeof trip.groupPrices === "object" ? trip.groupPrices : {};
  return {
    ...Object.fromEntries(groupPriceOptions.map(([key]) => {
      const value = Object.prototype.hasOwnProperty.call(savedPrices, key)
        ? savedPrices[key]
        : key === "1"
          ? trip.price
          : "";
      return [key, String(value ?? "").replace(/\D/g, "")];
    })),
    family: String(savedPrices.family ?? "").replace(/\D/g, ""),
  };
}

function formatBackupSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatBackupDate(value) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

function formatAnalyticsCount(value) {
  return new Intl.NumberFormat().format(value || 0);
}

function emailDeliveryLabel(status) {
  const labels = {
    sent: "Sent",
    sending: "Sending",
    failed: "Failed",
    not_configured: "Not configured",
    not_applicable: "Not applicable",
    pending: "Pending",
    legacy: "Not tracked",
  };
  return labels[status] || "Unknown";
}

function formatAnalyticsPeriod(value, interval) {
  const date = new Date(`${interval === "monthly" ? `${value}-01` : value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat(undefined, interval === "monthly"
      ? { month: "short", year: "2-digit", timeZone: "UTC" }
      : { month: "short", day: "numeric", timeZone: "UTC" }).format(date);
}

function saveGroupPrices(prices) {
  return {
    ...Object.fromEntries(groupPriceOptions.map(([key]) => {
      const amount = String(prices[key] ?? "").replace(/\D/g, "");
      return [key, amount ? Number(amount) : null];
    })),
    family: prices.family ? Number(String(prices.family).replace(/\D/g, "")) : null,
  };
}

function getTripTypePriceDraft(trip) {
  const savedPrices = trip.tripTypePrices && typeof trip.tripTypePrices === "object" ? trip.tripTypePrices : {};
  return Object.fromEntries(tripTypePriceOptions.map(([key]) => [
    key,
    String(savedPrices[key] ?? "").replace(/\D/g, ""),
  ]));
}

function saveTripTypePrices(prices) {
  return Object.fromEntries(tripTypePriceOptions.map(([key]) => {
    const amount = String(prices[key] ?? "").replace(/\D/g, "");
    return [key, amount ? Number(amount) : null];
  }));
}

function getDiscountDraft(trip, property, options) {
  const savedDiscounts = trip[property] && typeof trip[property] === "object" ? trip[property] : {};
  return Object.fromEntries(options.map(([key]) => {
    const discount = Number(savedDiscounts[key]);
    return [key, discountPercentOptions.includes(discount) ? discount : 0];
  }));
}

function saveDiscounts(discounts, options) {
  return Object.fromEntries(options.map(([key]) => {
    const discount = Number(discounts[key]);
    return [key, discountPercentOptions.includes(discount) ? discount : 0];
  }));
}

function formatGroupPrice(value) {
  const amount = Number(String(value ?? "").replace(/\D/g, ""));
  return amount > 0 ? `₹${new Intl.NumberFormat("en-IN").format(amount)}` : "Price on request";
}

const heroPageLabels = {
  domestic: "Domestic",
  pilgrimage: "Pilgrimage",
  about: "About Us",
  contact: "Contact",
};
const navItems = [
  { id: "overview", label: "Overview", icon: LayoutDashboard },
  { id: "analytics", label: "Analytics", icon: Activity },
  { id: "home", label: "Home page", icon: Compass },
  { id: "catalogs", label: "Packages & pages", icon: Layers3 },
  { id: "site-copy", label: "Website copy", icon: TextCursorInput },
  { id: "destinations", label: "Domestic trips", icon: Map },
  { id: "pilgrimages", label: "Pilgrimage trips", icon: Flower2 },
  { id: "leads", label: "Trip enquiries", icon: ClipboardList },
  { id: "backups", label: "Database backups", icon: Database },
  { id: "heroes", label: "Hero sections", icon: ImagePlus },
  { id: "about", label: "About Us", icon: ShieldCheck },
  { id: "contact", label: "Contact", icon: Phone },
];

function splitLines(value) {
  return String(value || "")
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function getPageHeroSlides(section) {
  if (Array.isArray(section?.slides) && section.slides.length) return section.slides;
  return section?.hero ? [section.hero] : [];
}

function getHeroPageInfo(page, content) {
  const [scope, id] = page.split(":");
  if (scope === "region" || scope === "season") {
    const items = scope === "region" ? content.regions : content.seasons;
    const item = items.find((entry) => entry.id === id);
    if (!item) {
      return {
        id,
        label: scope === "region" ? "Region" : "Season",
        storageKey: scope === "region" ? "regionPages" : "seasonPages",
        slideDefaults: {},
        heroDefaults: {},
      };
    }
    const presentation = content.siteContent.presentation;
    const copy = scope === "region" ? presentation.region : presentation.season;
    const slideDefaults = {
      eyebrow: copy.heroEyebrow,
      title: scope === "region" ? `${item.name} ${copy.heroTitleSuffix}` : item.name,
      alt: `${item.name} travel landscape`,
      copy: `${copy.heroCopyPrefix} ${item.places}.`,
    };
    return {
      id,
      label: item.name,
      storageKey: scope === "region" ? "regionPages" : "seasonPages",
      slideDefaults,
      heroDefaults: { ...slideDefaults, mediaType: "image", src: item.image },
    };
  }
  return {
    id: page,
    label: heroPageLabels[page] || page,
    storageKey: "",
    slideDefaults: content.siteContent[page]?.hero || {},
    heroDefaults: content.siteContent[page]?.hero || {},
  };
}

function createHeroPageSection(info) {
  return { hero: { ...emptyHero, ...info.heroDefaults } };
}

function getHeroPageSection(siteContent, page, content) {
  const info = getHeroPageInfo(page, content);
  if (info.storageKey) {
    return siteContent[info.storageKey]?.[info.id] || createHeroPageSection(info);
  }
  return siteContent[page] || createHeroPageSection(info);
}

function ensureHeroPageSection(siteContent, page, content) {
  const info = getHeroPageInfo(page, content);
  if (info.storageKey) {
    if (!siteContent[info.storageKey]) siteContent[info.storageKey] = {};
    if (!siteContent[info.storageKey][info.id]) {
      siteContent[info.storageKey][info.id] = createHeroPageSection(info);
    }
    return siteContent[info.storageKey][info.id];
  }
  if (!siteContent[page]) siteContent[page] = createHeroPageSection(info);
  return siteContent[page];
}

function MediaPreview({ src, mediaType, alt = "", videoLoop = false, heroPreview = false, imagePosition = "50%" }) {
  const previewClass = heroPreview
    ? "admin-media-preview admin-hero-media-preview"
    : "admin-media-preview";
  const previewStyle = heroPreview ? { objectPosition: `center ${imagePosition}` } : undefined;
  if (!src) return <div className="admin-media-empty"><ImagePlus size={19} /> No media selected</div>;
  if (mediaType === "video") {
    const video = parseHeroVideoUrl(src, { autoplay: false, loop: videoLoop });
    if (!video.valid) {
      return <div className="admin-video-preview-error" role="alert">{video.error}</div>;
    }
    if (video.isEmbed) {
      return (
        <div className="admin-video-embed-preview">
          <iframe
            className={heroPreview ? "admin-hero-video-embed" : ""}
            src={video.embedUrl}
            title={alt || `${video.platformLabel} video preview`}
            allow="autoplay; encrypted-media; picture-in-picture; fullscreen; web-share"
            allowFullScreen
            loading="lazy"
            referrerPolicy="strict-origin-when-cross-origin"
          />
          <small>
            {video.requiresInteraction
              ? "This video may require a click or public embed permission."
              : "If embedding is blocked, open the original video."}
            {" "}
            <a href={video.sourceUrl} target="_blank" rel="noreferrer">Open on {video.platformLabel}</a>
          </small>
        </div>
      );
    }
    return (
      <video
        className={previewClass}
        src={video.sourceUrl}
        controls
        muted
        loop={videoLoop}
        playsInline
        aria-label={alt || "Media preview"}
        style={previewStyle}
      />
    );
  }
  return <img className={previewClass} src={src} alt={alt} style={previewStyle} />;
}

function MediaField({
  value,
  onChange,
  mediaType,
  onMediaTypeChange,
  onUpload,
  label = "Hero media",
  allowVideo = true,
  videoLoop = false,
  onVideoLoopChange,
  heroPreview = false,
  heroImagePosition = "50%",
}) {
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const parsedVideo = value ? parseHeroVideoUrl(value, { loop: videoLoop }) : null;

  const selectFile = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setUploadError("");
    setUploading(true);
    try {
      const url = await onUpload(file);
      onChange(url);
      const isVideo = file.type.startsWith("video/");
      onMediaTypeChange(isVideo ? "video" : "image");
      if (isVideo) {
        const details = parseHeroVideoUrl(url, { loop: videoLoop });
        if (!details.valid) setUploadError(details.error);
      }
    } catch (error) {
      setUploadError(error.message);
    } finally {
      setUploading(false);
    }
  };

  const handleUrlChange = (nextValue) => {
    onChange(nextValue);
    if (!allowVideo || !nextValue.trim()) return;
    const details = parseHeroVideoUrl(nextValue, { loop: videoLoop });
    if (details.valid || details.platform) onMediaTypeChange("video");
  };

  return (
    <div className="admin-field admin-media-field">
      <span>{label}</span>
      <div className="admin-media-tools">
        {allowVideo && (
          <select aria-label={`${label} type`} value={mediaType || "image"} onChange={(event) => onMediaTypeChange(event.target.value)}>
            <option value="image">Photo</option>
            <option value="video">Video</option>
          </select>
        )}
        <label className="admin-upload-button">
          <Upload size={15} /> {uploading ? "Uploading…" : "Upload file"}
          <input type="file" accept={allowVideo ? "image/jpeg,image/png,image/webp,video/mp4,video/webm" : "image/jpeg,image/png,image/webp"} disabled={uploading} onChange={selectFile} />
        </label>
      </div>
      <input
        value={value || ""}
        onChange={(event) => handleUrlChange(event.target.value)}
        placeholder={mediaType === "video"
          ? "Paste a supported video URL or direct MP4/WebM link"
          : "Or paste a media URL"}
      />
      {uploadError && <small className="admin-error">{uploadError}</small>}
      {allowVideo && mediaType === "video" && parsedVideo && !parsedVideo.valid && (
        <small className="admin-error" role="alert">{parsedVideo.error}</small>
      )}
      {allowVideo && mediaType === "video" && parsedVideo?.valid && (
        <small>Detected: {getHeroVideoPlatformLabel(parsedVideo.platform)}</small>
      )}
      {allowVideo && mediaType === "video" && onVideoLoopChange && (
        <label className="admin-checkbox-field admin-video-loop-field">
          <input type="checkbox" checked={videoLoop} onChange={(event) => onVideoLoopChange(event.target.checked)} />
          Loop video where the platform supports it
        </label>
      )}
      <MediaPreview
        src={value}
        mediaType={mediaType}
        videoLoop={videoLoop}
        heroPreview={heroPreview}
        imagePosition={heroImagePosition}
      />
      <small>JPEG, PNG, WebP, MP4 or WebM · 25 MB maximum</small>
    </div>
  );
}

function TripGalleryField({ images, onChange, onUpload }) {
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");

  const selectFiles = async (event) => {
    const files = Array.from(event.target.files || []);
    event.target.value = "";
    if (!files.length) return;

    setUploadError("");
    setUploading(true);
    const uploadedImages = [];
    try {
      for (const file of files) {
        if (!file.type.startsWith("image/")) {
          throw new Error("Choose image files for the trip gallery.");
        }
        uploadedImages.push(await onUpload(file));
      }
      onChange([...images, ...uploadedImages]);
    } catch (error) {
      if (uploadedImages.length) onChange([...images, ...uploadedImages]);
      setUploadError(uploadedImages.length
        ? `${uploadedImages.length} image(s) added. ${error.message}`
        : error.message);
    } finally {
      setUploading(false);
    }
  };

  const removeImage = (imageToRemove) => {
    onChange(images.filter((image) => image !== imageToRemove));
  };

  return (
    <div className="admin-field admin-trip-gallery-field">
      <span>Trip gallery images</span>
      <label className="admin-upload-button">
        <ImagePlus size={15} /> {uploading ? "Uploading images…" : "Upload multiple images"}
        <input
          type="file"
          accept="image/jpeg,image/png,image/webp"
          multiple
          disabled={uploading}
          onChange={selectFiles}
        />
      </label>
      {uploadError && <small className="admin-error" role="alert">{uploadError}</small>}
      {images.length > 0 ? (
        <div className="admin-trip-gallery-grid">
          {images.map((image, index) => (
            <div className="admin-trip-gallery-item" key={`${image}-${index}`}>
              <img src={image} alt={`Trip gallery image ${index + 1}`} />
              <button
                type="button"
                className="admin-danger-button"
                onClick={() => removeImage(image)}
                aria-label={`Remove gallery image ${index + 1}`}
                disabled={uploading}
              >
                <Trash2 size={13} /> Remove
              </button>
            </div>
          ))}
        </div>
      ) : (
        <small>Add several photos for the trip detail slideshow.</small>
      )}
      <small>JPEG, PNG or WebP · up to 25 MB per image</small>
    </div>
  );
}

function EditorModal({ title, children, onClose, onSubmit, submitLabel = "Save changes", saving = false }) {
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  return (
    <div
      className="admin-modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <form
        className="admin-editor-modal"
        onSubmit={async (event) => {
          event.preventDefault();
          setSubmitError("");
          setSubmitting(true);
          try {
            await onSubmit();
          } catch (error) {
            setSubmitError(error.message || "Could not save these changes.");
          } finally {
            setSubmitting(false);
          }
        }}
      >
        <div className="admin-editor-heading">
          <div><p className="admin-eyebrow">Content editor</p><h2>{title}</h2></div>
          <button type="button" className="admin-icon-button" onClick={onClose} aria-label="Close editor" disabled={saving || submitting}><X size={19} /></button>
        </div>
        <div className="admin-editor-fields">
          {submitError && <p className="admin-alert" role="alert">{submitError}</p>}
          {children}
        </div>
        <div className="admin-editor-actions">
          <button type="button" className="admin-secondary-button" onClick={onClose} disabled={saving || submitting}>Cancel</button>
          <button className="admin-primary-button" disabled={saving || submitting}>
            <Check size={15} /> {saving || submitting ? "Saving…" : submitLabel}
          </button>
        </div>
      </form>
    </div>
  );
}

function TextField({ label, value, onChange, multiline = false, ...props }) {
  return (
    <label className="admin-field">
      <span>{label}</span>
      {multiline ? (
        <textarea value={value || ""} onChange={(event) => onChange(event.target.value)} rows={4} {...props} />
      ) : (
        <input value={value || ""} onChange={(event) => onChange(event.target.value)} {...props} />
      )}
    </label>
  );
}

function DurationField({ label, value, onChange, options }) {
  const durations = value && !options.includes(value) ? [value, ...options] : options;
  return (
    <label className="admin-field">
      <span>{label}</span>
      <select aria-label={label} value={value || ""} onChange={(event) => onChange(event.target.value)} required>
        <option value="">Choose duration</option>
        {durations.map((duration) => <option key={duration} value={duration}>{duration}</option>)}
      </select>
    </label>
  );
}

function DiscountField({ value, onChange }) {
  return (
    <label className="admin-field admin-discount-field">
      <span>Discount</span>
      <select value={value} onChange={(event) => onChange(Number(event.target.value))}>
        {discountPercentOptions.map((percent) => (
          <option value={percent} key={percent}>
            {percent === 0 ? "0% · No discount" : `${percent}% off`}
          </option>
        ))}
      </select>
    </label>
  );
}

function GroupPriceEditor({
  prices,
  groupPriceDiscounts,
  tripTypePrices,
  tripTypePriceDiscounts,
  onChange,
  onDiscountChange,
  onTripTypeChange,
  onTripTypeDiscountChange,
}) {
  return (
    <div className="admin-price-editor">
      <div>
        <strong>Group prices</strong>
        <p>Enter the total package price and its separate discount for each group size. Choose 0% to keep the regular price.</p>
      </div>
      <div className="admin-price-grid">
        {groupPriceOptions.map(([key, label]) => (
          <div className="admin-price-tier" key={key}>
            <TextField
              label={label}
              type="number"
              min="0"
              step="1"
              value={prices[key]}
              onChange={(value) => onChange({ ...prices, [key]: value })}
              placeholder="Amount in ₹"
            />
            <DiscountField
              value={groupPriceDiscounts[key]}
              onChange={(value) => onDiscountChange({ ...groupPriceDiscounts, [key]: value })}
            />
          </div>
        ))}
      </div>
      <div className="admin-price-section">
        <strong>Group trip rates</strong>
        <p>Set a per-person rate and separate discount for each trip type. The customer total uses the discounted rate and manual headcount.</p>
      </div>
      <div className="admin-price-grid">
        {tripTypePriceOptions.map(([key, label]) => (
          <div className="admin-price-tier" key={key}>
            <TextField
              label={label}
              type="number"
              min="0"
              step="1"
              value={tripTypePrices[key]}
              onChange={(value) => onTripTypeChange({ ...tripTypePrices, [key]: value })}
              placeholder="Rate per person in ₹"
            />
            <DiscountField
              value={tripTypePriceDiscounts[key]}
              onChange={(value) => onTripTypeDiscountChange({ ...tripTypePriceDiscounts, [key]: value })}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

function DestinationEditor({ trip, states, onUpload, onClose, onSave, saving }) {
  const [draft, setDraft] = useState(() => ({
    ...trip,
    gallery: Array.isArray(trip.gallery) ? trip.gallery : (trip.image ? [trip.image] : []),
    groupPrices: getGroupPriceDraft(trip),
    groupPriceDiscounts: getDiscountDraft(trip, "groupPriceDiscounts", groupPriceOptions),
    tripTypePrices: getTripTypePriceDraft(trip),
    tripTypePriceDiscounts: getDiscountDraft(trip, "tripTypePriceDiscounts", tripTypePriceOptions),
    tagsText: (trip.tags || []).join(", "),
    seasonsText: (trip.seasons || [trip.season].filter(Boolean)).join(", "),
    highlightsText: (trip.highlights || []).join("\n"),
    itineraryText: (trip.itinerary || []).join("\n"),
  }));
  const update = (key, value) => setDraft((current) => ({ ...current, [key]: value }));
  const stateRegion = states.find((item) => item.name === draft.state)?.region || draft.region || "";
  const save = () => {
    const groupPrices = saveGroupPrices(draft.groupPrices);
    const groupPriceDiscounts = saveDiscounts(draft.groupPriceDiscounts, groupPriceOptions);
    const tripTypePrices = saveTripTypePrices(draft.tripTypePrices);
    const tripTypePriceDiscounts = saveDiscounts(draft.tripTypePriceDiscounts, tripTypePriceOptions);
    return onSave({
      ...trip,
      ...draft,
      groupPrices,
      groupPriceDiscounts,
      tripTypePrices,
      tripTypePriceDiscounts,
      price: formatGroupPrice(groupPrices["1"]),
      region: stateRegion,
      tags: splitLines(draft.tagsText.replace(/,/g, "\n")),
      season: splitLines(draft.seasonsText.replace(/,/g, "\n"))[0] || "",
      seasons: splitLines(draft.seasonsText.replace(/,/g, "\n")),
      highlights: splitLines(draft.highlightsText),
      itinerary: splitLines(draft.itineraryText),
      gallery: draft.image
        ? [...new Set([draft.image, ...draft.gallery.filter((image) => image !== draft.image)])]
        : [...new Set(draft.gallery)],
    });
  };
  return (
    <EditorModal title={trip.name ? `Edit ${trip.name}` : "Add domestic destination"} onClose={onClose} onSubmit={save} saving={saving}>
      <div className="admin-field-row">
        <TextField label="Destination name" value={draft.name} onChange={(value) => update("name", value)} required />
        <label className="admin-field"><span>Indian state / UT</span>
          <select value={draft.state || ""} onChange={(event) => update("state", event.target.value)} required>
            <option value="">Choose a state</option>{states.map((item) => <option key={item.name} value={item.name}>{item.name}</option>)}
          </select>
        </label>
      </div>
      <div className="admin-field-row">
        <TextField label="Region" value={stateRegion} onChange={() => {}} readOnly />
        <DurationField label="Duration" value={draft.days} onChange={(value) => update("days", value)} options={destinationDurations} />
      </div>
      <GroupPriceEditor
        prices={draft.groupPrices}
        groupPriceDiscounts={draft.groupPriceDiscounts}
        tripTypePrices={draft.tripTypePrices}
        tripTypePriceDiscounts={draft.tripTypePriceDiscounts}
        onChange={(value) => update("groupPrices", value)}
        onDiscountChange={(value) => update("groupPriceDiscounts", value)}
        onTripTypeChange={(value) => update("tripTypePrices", value)}
        onTripTypeDiscountChange={(value) => update("tripTypePriceDiscounts", value)}
      />
      <MediaField
        label="Destination card photo"
        value={draft.image}
        mediaType="image"
        onChange={(value) => update("image", value)}
        onMediaTypeChange={() => {}}
        onUpload={async (file) => {
          if (!file.type.startsWith("image/")) throw new Error("Please choose an image for a destination card.");
          return await onUpload(file);
        }}
        allowVideo={false}
      />
      <TripGalleryField
        images={draft.gallery}
        onChange={(value) => update("gallery", value)}
        onUpload={onUpload}
      />
      <TextField label="Short overview" value={draft.overview} onChange={(value) => update("overview", value)} multiline />
      <TextField label="Included tags (comma-separated)" value={draft.tagsText} onChange={(value) => update("tagsText", value)} placeholder="Hotel, Transfers, Sightseeing" />
      <TextField label="Seasons (comma-separated)" value={draft.seasonsText} onChange={(value) => update("seasonsText", value)} placeholder="Winter, Summer" />
      <TextField label="Highlights (one per line)" value={draft.highlightsText} onChange={(value) => update("highlightsText", value)} multiline />
      <TextField label="Itinerary (one stop per line)" value={draft.itineraryText} onChange={(value) => update("itineraryText", value)} multiline />
    </EditorModal>
  );
}

function AttractionPicker({ state, values, options, onChange }) {
  const [selected, setSelected] = useState("");
  const [custom, setCustom] = useState("");
  const add = (value) => {
    const clean = value.trim();
    if (clean && !values.includes(clean)) onChange([...values, clean]);
    setSelected("");
    setCustom("");
  };
  return (
    <div className="admin-field">
      <span>Temples & monuments</span>
      <div className="admin-attraction-add">
        <select value={selected} onChange={(event) => setSelected(event.target.value)} disabled={!state || !options.length}>
          <option value="">{state ? "Choose an attraction" : "Choose a state first"}</option>
          {options.map((place) => <option key={place}>{place}</option>)}
        </select>
        <button type="button" className="admin-secondary-button" disabled={!selected} onClick={() => add(selected)}><Plus size={14} /> Add</button>
      </div>
      <div className="admin-attraction-add">
        <input value={custom} onChange={(event) => setCustom(event.target.value)} placeholder="Or add another attraction" />
        <button type="button" className="admin-secondary-button" disabled={!custom.trim()} onClick={() => add(custom)}><Plus size={14} /> Add</button>
      </div>
      <div className="admin-chip-list">
        {values.map((place) => (
          <button type="button" className="admin-chip" key={place} onClick={() => onChange(values.filter((item) => item !== place))}>
            {place} <X size={12} />
          </button>
        ))}
      </div>
    </div>
  );
}

function PilgrimageEditor({ trip, states, attractions, onUpload, onClose, onSave, saving }) {
  const [draft, setDraft] = useState(() => ({
    ...trip,
    gallery: Array.isArray(trip.gallery) ? trip.gallery : (trip.image ? [trip.image] : []),
    groupPrices: getGroupPriceDraft(trip),
    groupPriceDiscounts: getDiscountDraft(trip, "groupPriceDiscounts", groupPriceOptions),
    tripTypePrices: getTripTypePriceDraft(trip),
    tripTypePriceDiscounts: getDiscountDraft(trip, "tripTypePriceDiscounts", tripTypePriceOptions),
    attractions: trip.attractions || [],
    highlightsText: (trip.highlights || []).join("\n"),
    itineraryText: (trip.itinerary || []).join("\n"),
  }));
  const update = (key, value) => setDraft((current) => ({ ...current, [key]: value }));
  const attractionOptions = attractions[draft.state] || [];
  return (
    <EditorModal title={trip.name ? `Edit ${trip.name}` : "Add pilgrimage destination"} onClose={onClose} onSubmit={() => {
      const groupPrices = saveGroupPrices(draft.groupPrices);
      const groupPriceDiscounts = saveDiscounts(draft.groupPriceDiscounts, groupPriceOptions);
      const tripTypePrices = saveTripTypePrices(draft.tripTypePrices);
      const tripTypePriceDiscounts = saveDiscounts(draft.tripTypePriceDiscounts, tripTypePriceOptions);
      return onSave({
        ...draft,
        groupPrices,
        groupPriceDiscounts,
        tripTypePrices,
        tripTypePriceDiscounts,
        price: formatGroupPrice(groupPrices["1"]),
        highlights: splitLines(draft.highlightsText),
        itinerary: splitLines(draft.itineraryText),
        gallery: draft.image
          ? [...new Set([draft.image, ...draft.gallery.filter((image) => image !== draft.image)])]
          : [...new Set(draft.gallery)],
      });
    }} saving={saving}>
      <div className="admin-field-row">
        <TextField label="Pilgrimage / tour name" value={draft.name} onChange={(value) => update("name", value)} required />
        <label className="admin-field"><span>Indian state / UT</span>
          <select value={draft.state || ""} onChange={(event) => setDraft((current) => ({ ...current, state: event.target.value, attractions: [] }))} required>
            <option value="">Choose a state</option>{states.map((item) => <option key={item.name} value={item.name}>{item.name}</option>)}
          </select>
        </label>
      </div>
      <div className="admin-field-row">
        <DurationField label="Duration" value={draft.days} onChange={(value) => update("days", value)} options={pilgrimageDurations} />
      </div>
      <GroupPriceEditor
        prices={draft.groupPrices}
        groupPriceDiscounts={draft.groupPriceDiscounts}
        tripTypePrices={draft.tripTypePrices}
        tripTypePriceDiscounts={draft.tripTypePriceDiscounts}
        onChange={(value) => update("groupPrices", value)}
        onDiscountChange={(value) => update("groupPriceDiscounts", value)}
        onTripTypeChange={(value) => update("tripTypePrices", value)}
        onTripTypeDiscountChange={(value) => update("tripTypePriceDiscounts", value)}
      />
      <TextField label="Route" value={draft.route} onChange={(value) => update("route", value)} placeholder="Temple · City · Temple" />
      <MediaField
        label="Pilgrimage card photo"
        value={draft.image}
        mediaType="image"
        onChange={(value) => update("image", value)}
        onMediaTypeChange={() => {}}
        onUpload={async (file) => {
          if (!file.type.startsWith("image/")) throw new Error("Please choose an image for a pilgrimage card.");
          return await onUpload(file);
        }}
        allowVideo={false}
      />
      <TripGalleryField
        images={draft.gallery}
        onChange={(value) => update("gallery", value)}
        onUpload={onUpload}
      />
      <TextField label="Short overview" value={draft.overview} onChange={(value) => update("overview", value)} multiline />
      <AttractionPicker
        state={draft.state}
        values={draft.attractions}
        options={attractionOptions}
        onChange={(value) => update("attractions", value)}
      />
      <TextField label="Highlights (one per line)" value={draft.highlightsText} onChange={(value) => update("highlightsText", value)} multiline />
      <TextField label="Itinerary (one stop per line)" value={draft.itineraryText} onChange={(value) => update("itineraryText", value)} multiline />
    </EditorModal>
  );
}

function HeroEditor({ page, content, onUpload, onChange }) {
  const [slideIndex, setSlideIndex] = useState(0);
  const slides = content.siteContent.home.slides || [];

  if (page === "home") {
    const slide = slides[slideIndex];
    const updateSlide = (key, value) => onChange((draft) => {
      draft.siteContent.home.slides[slideIndex] = { ...draft.siteContent.home.slides[slideIndex], [key]: value };
    });
    const addSlide = () => {
      const newSlide = {
        ...emptyHero,
        id: `home-${Date.now()}`,
        eyebrow: "Plan Your Next Journey",
        title: "Add a headline",
        highlight: "",
        alt: "India travel destination",
      };
      onChange((draft) => {
        draft.siteContent.home.slides.unshift(newSlide);
      });
      setSlideIndex(0);
    };
    const removeSlide = () => {
      if (slides.length < 2) return;
      onChange((draft) => {
        draft.siteContent.home.slides.splice(slideIndex, 1);
      });
      setSlideIndex((index) => Math.max(0, Math.min(index, slides.length - 2)));
    };
    return (
      <div className="admin-panel">
        <div className="admin-panel-heading">
          <div><p className="admin-eyebrow">Homepage slideshow</p><h2>Home hero slides</h2><p>Change each slide’s media and the text displayed over it.</p></div>
          <div className="admin-button-row">
            <button type="button" className="admin-secondary-button" onClick={addSlide}><Plus size={15} /> Add slide</button>
            <button type="button" className="admin-danger-button" disabled={slides.length < 2} onClick={removeSlide}><Trash2 size={15} /> Remove</button>
          </div>
        </div>
        {slides.length > 1 && <div className="admin-slide-tabs">{slides.map((item, index) => <button key={item.id} className={index === slideIndex ? "active" : ""} onClick={() => setSlideIndex(index)}>Slide {index + 1}</button>)}</div>}
        {slide ? (
          <div className="admin-form-grid">
            <MediaField
              value={slide.src}
              mediaType={slide.mediaType}
              onChange={(value) => updateSlide("src", value)}
              onMediaTypeChange={(value) => updateSlide("mediaType", value)}
              onUpload={onUpload}
              videoLoop={slide.videoLoop === true}
              onVideoLoopChange={(value) => updateSlide("videoLoop", value)}
              heroPreview
              heroImagePosition="47%"
            />
            <div className="admin-form-fields">
              <TextField label="Image description (alt text)" value={slide.alt} onChange={(value) => updateSlide("alt", value)} />
              <TextField label="Small heading" value={slide.eyebrow} onChange={(value) => updateSlide("eyebrow", value)} />
              <div className="admin-field-row">
                <TextField label="Main heading" value={slide.title} onChange={(value) => updateSlide("title", value)} />
                <TextField label="Highlighted heading" value={slide.highlight} onChange={(value) => updateSlide("highlight", value)} />
              </div>
              <TextField label="Supporting text" value={slide.copy} onChange={(value) => updateSlide("copy", value)} multiline />
            </div>
          </div>
        ) : <p className="admin-empty">Add a slide to begin editing the homepage hero.</p>}
      </div>
    );
  }

  const pageInfo = getHeroPageInfo(page, content);
  const section = getHeroPageSection(content.siteContent, page, content);
  const pageSlides = getPageHeroSlides(section);
  const slide = pageSlides[slideIndex];
  const heroImagePosition = page === "pilgrimage" &&
    (!slide?.imagePosition || slide.imagePosition === "65%")
    ? "38%"
    : slide?.imagePosition || "50%";
  const updateSlide = (key, value) => onChange((draft) => {
    const pageContent = ensureHeroPageSection(draft.siteContent, page, content);
    const currentSlides = getPageHeroSlides(pageContent);
    pageContent.slides = currentSlides.map((item, index) => (
      index === slideIndex ? { ...item, [key]: value } : item
    ));
    if (slideIndex === 0) pageContent.hero = pageContent.slides[0];
  });
  const addSlide = () => {
    onChange((draft) => {
      const pageContent = ensureHeroPageSection(draft.siteContent, page, content);
      pageContent.slides = [
        {
          ...emptyHero,
          id: `${page}-${Date.now()}`,
          ...pageInfo.slideDefaults,
        },
        ...getPageHeroSlides(pageContent),
      ];
      pageContent.hero = pageContent.slides[0];
    });
    setSlideIndex(0);
  };
  const removeSlide = () => {
    if (pageSlides.length < 2) return;
    onChange((draft) => {
      const pageContent = ensureHeroPageSection(draft.siteContent, page, content);
      pageContent.slides = getPageHeroSlides(pageContent).filter((_, index) => index !== slideIndex);
      pageContent.hero = pageContent.slides[0];
    });
    setSlideIndex((index) => Math.max(0, Math.min(index, pageSlides.length - 2)));
  };
  return (
    <div className="admin-panel">
      <div className="admin-panel-heading">
        <div>
          <p className="admin-eyebrow">{pageInfo.label} page slideshow</p>
          <h2>{pageInfo.label} hero slides</h2>
          <p>New slides appear first on this page only. Save changes to publish them.</p>
        </div>
        <div className="admin-button-row">
          <button type="button" className="admin-secondary-button" onClick={addSlide}><Plus size={15} /> Add image slide</button>
          <button type="button" className="admin-danger-button" disabled={pageSlides.length < 2} onClick={removeSlide}><Trash2 size={15} /> Remove</button>
        </div>
      </div>
      {pageSlides.length > 1 && <div className="admin-slide-tabs">{pageSlides.map((item, index) => <button type="button" key={item.id || index} className={index === slideIndex ? "active" : ""} onClick={() => setSlideIndex(index)}>Slide {index + 1}</button>)}</div>}
      {slide ? <div className="admin-form-grid">
        <MediaField
          value={slide.src}
          mediaType={slide.mediaType}
          onChange={(value) => updateSlide("src", value)}
          onMediaTypeChange={(value) => updateSlide("mediaType", value)}
          onUpload={onUpload}
          videoLoop={slide.videoLoop === true}
          onVideoLoopChange={(value) => updateSlide("videoLoop", value)}
          heroPreview
          heroImagePosition={heroImagePosition}
        />
        <div className="admin-form-fields">
          <TextField label="Image description (alt text)" value={slide.alt} onChange={(value) => updateSlide("alt", value)} />
          <TextField label="Small heading" value={slide.eyebrow} onChange={(value) => updateSlide("eyebrow", value)} />
          <TextField label="Main heading" value={slide.title} onChange={(value) => updateSlide("title", value)} />
          <TextField label="Supporting text" value={slide.copy} onChange={(value) => updateSlide("copy", value)} multiline />
          <TextField label="Image focus position (optional)" value={heroImagePosition} onChange={(value) => updateSlide("imagePosition", value)} placeholder="e.g. 60%" />
        </div>
      </div> : <p className="admin-empty">Add an image slide to begin editing this page hero.</p>}
    </div>
  );
}

function CatalogRecordEditor({ collection, item, onClose, onSave, onUpload, saving }) {
  const [draft, setDraft] = useState({
    ...item,
    highlightsText: (item.highlights || []).join("\n"),
  });
  const update = (key, value) => setDraft((current) => ({ ...current, [key]: value }));
  const typeLabel = collection === "packages" ? "Package" : collection === "regions" ? "Region" : "Season";
  const title = draft.title || draft.name || `New ${typeLabel.toLowerCase()}`;
  const isPackage = collection === "packages";
  const isRegion = collection === "regions";

  const submit = () => {
    const value = { ...draft };
    if (isPackage) {
      value.highlights = splitLines(draft.highlightsText);
      delete value.highlightsText;
    }
    return onSave(value);
  };

  return (
    <EditorModal
      title={`${item.id && (item.title || item.name) ? "Edit" : "Add"} ${typeLabel}: ${title}`}
      onClose={onClose}
      onSubmit={submit}
      saving={saving}
    >
      <TextField
        label={`${typeLabel} ID`}
        value={draft.id}
        onChange={(value) => update("id", value)}
        placeholder="lowercase-id"
        pattern="[a-z0-9]+(?:-[a-z0-9]+)*"
        required
      />
      <TextField
        label={isPackage ? "Package title" : `${typeLabel} name`}
        value={isPackage ? draft.title : draft.name}
        onChange={(value) => update(isPackage ? "title" : "name", value)}
        required
      />
      {isPackage && (
        <>
          <TextField label="Short description" value={draft.description} onChange={(value) => update("description", value)} multiline />
          <TextField label="Card button label" value={draft.label} onChange={(value) => update("label", value)} />
          <label className="admin-field">
            <span>Card destination</span>
            <select value={draft.href || ""} onChange={(event) => update("href", event.target.value)} required>
              <option value="">Choose a page</option>
              <option value="/domestic">Domestic trips</option>
              <option value="/pilgrimage">Pilgrimage trips</option>
            </select>
          </label>
          <label className="admin-field">
            <span>Card icon</span>
            <select value={draft.icon || "mountain"} onChange={(event) => update("icon", event.target.value)}>
              <option value="mountain">Mountain</option>
              <option value="temple">Temple</option>
            </select>
          </label>
          <label className="admin-field">
            <span>Card theme</span>
            <select value={draft.theme || "teal"} onChange={(event) => update("theme", event.target.value)}>
              <option value="teal">Teal</option>
              <option value="saffron">Saffron</option>
            </select>
          </label>
          <TextField label="Overview" value={draft.overview} onChange={(value) => update("overview", value)} multiline />
          <TextField label="Highlights (one per line)" value={draft.highlightsText} onChange={(value) => update("highlightsText", value)} multiline />
        </>
      )}
      {!isPackage && (
        <>
          <TextField label="Places shown on cards" value={draft.places} onChange={(value) => update("places", value)} multiline />
          {isRegion ? null : (
            <div className="admin-field-row">
              <label className="admin-field">
                <span>Season icon</span>
                <select value={draft.icon || "flower"} onChange={(event) => update("icon", event.target.value)}>
                  <option value="snowflake">Snowflake</option>
                  <option value="sun">Sun</option>
                  <option value="cloud-rain">Rain</option>
                  <option value="flower">Flower</option>
                </select>
              </label>
              <label className="admin-field">
                <span>Season color</span>
                <select value={draft.color || "ice"} onChange={(event) => update("color", event.target.value)}>
                  <option value="ice">Ice</option>
                  <option value="sun">Sun</option>
                  <option value="rain">Rain</option>
                  <option value="flower">Flower</option>
                </select>
              </label>
            </div>
          )}
        </>
      )}
      <MediaField
        label={`${typeLabel} card image`}
        value={draft.image}
        mediaType="image"
        onChange={(value) => update("image", value)}
        onMediaTypeChange={() => {}}
        onUpload={onUpload}
        allowVideo={false}
      />
    </EditorModal>
  );
}

function CatalogManager({ title, eyebrow, description, collection, items, onAdd, onEdit, onDelete }) {
  const label = collection === "packages" ? "package" : collection === "regions" ? "region" : "season";
  return (
    <div className="admin-panel">
      <div className="admin-panel-heading">
        <div><p className="admin-eyebrow">{eyebrow}</p><h2>{title}</h2><p>{description}</p></div>
        <button type="button" className="admin-primary-button" onClick={() => onAdd(collection)}>
          <Plus size={15} /> Add {label}
        </button>
      </div>
      <div className="admin-package-edit-grid">
        {items.map((item) => {
          const itemTitle = item.title || item.name;
          return (
            <article key={item.id}>
              <img src={item.image} alt="" />
              <div>
                <strong>{itemTitle}</strong>
                <small>{item.description || item.places || item.href || ""}</small>
                <div className="admin-button-row">
                  <button type="button" className="admin-secondary-button" onClick={() => onEdit(collection, item)}>
                    <Pencil size={14} /> Edit
                  </button>
                  <button
                    type="button"
                    className="admin-danger-button"
                    onClick={() => onDelete(collection, item)}
                    aria-label={`Delete ${itemTitle}`}
                  >
                    <Trash2 size={14} /> Delete
                  </button>
                </div>
              </div>
            </article>
          );
        })}
        {!items.length && <p className="admin-empty">No {label}s yet. Add one to publish it on the website.</p>}
      </div>
    </div>
  );
}

function ContactFormFieldsEditor({ fields, onChange }) {
  const updateField = (index, key, value) => {
    onChange(fields.map((field, fieldIndex) => (
      fieldIndex === index ? { ...field, [key]: value } : field
    )));
  };
  const addField = () => {
    const id = `custom-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    onChange([
      ...fields,
      { id, label: "New question", type: "text", required: false, visible: true, options: [] },
    ]);
  };

  return (
    <div className="admin-panel admin-contact-form-fields">
      <div className="admin-panel-heading">
        <div>
          <p className="admin-eyebrow">Trip enquiry form</p>
          <h2>Form fields</h2>
          <p>Rename, hide or remove fields. Add text or choice fields for future questions.</p>
        </div>
        <button type="button" className="admin-secondary-button" onClick={addField}><Plus size={14} /> Add field</button>
      </div>
      {fields.length ? fields.map((field, index) => {
        const fixedChannelOptions = field.id === "deliveryMethod";
        return (
          <div className="admin-contact-field-card" key={field.id}>
            <div className="admin-contact-field-controls">
              <TextField
                label="Field label"
                value={field.label}
                onChange={(value) => updateField(index, "label", value)}
                required
              />
              <label className="admin-field">
                <span>Input type</span>
                <select
                  value={field.type}
                  disabled={fixedChannelOptions}
                  onChange={(event) => updateField(index, "type", event.target.value)}
                >
                  <option value="text">Text</option>
                  <option value="date">Date</option>
                  <option value="select">Options</option>
                </select>
              </label>
              <label className="admin-checkbox-field">
                <input
                  type="checkbox"
                  checked={field.visible !== false}
                  onChange={(event) => updateField(index, "visible", event.target.checked)}
                />
                Show on form
              </label>
              <label className="admin-checkbox-field">
                <input
                  type="checkbox"
                  checked={field.required === true}
                  onChange={(event) => updateField(index, "required", event.target.checked)}
                />
                Required
              </label>
              <button
                type="button"
                className="admin-secondary-button admin-remove-field"
                onClick={() => onChange(fields.filter((_, fieldIndex) => fieldIndex !== index))}
              >
                <Trash2 size={14} /> Remove
              </button>
            </div>
            {field.type === "select" && (
              fixedChannelOptions
                ? <p className="admin-field-hint">WhatsApp and Email are fixed options for message delivery.</p>
                : <TextField
                    label="Options (one per line)"
                    value={(field.options || []).join("\n")}
                    onChange={(value) => updateField(index, "options", value.split(/\r?\n/).map((option) => option.trim()).filter(Boolean))}
                    multiline
                    placeholder={"Option one\nOption two"}
                  />
            )}
          </div>
        );
      }) : <p className="admin-empty">No form fields. Add a field to start building the contact form.</p>}
    </div>
  );
}

function SiteTextEditor({ page, content, onChange }) {
  const config = content.siteContent[page];
  const fields = page === "about"
    ? [["storyEyebrow", "Story eyebrow"], ["storyTitle", "Story heading"], ["storyCopy", "Story text"], ["valuesTitle", "Values heading"]]
    : [["introEyebrow", "Intro eyebrow"], ["introTitle", "Intro heading"], ["introCopy", "Intro text"]];
  const contactFields = [
    ["contactEmail", "Contact email", "email"],
    ["whatsappNumber", "WhatsApp number", "tel"],
    ["instagramUrl", "Instagram profile URL", "url"],
  ];
  const update = (key, value) => onChange((draft) => {
    draft.siteContent[page][key] = value;
  });
  return (
    <div className="admin-panel">
      <div className="admin-panel-heading"><div><p className="admin-eyebrow">Page copy</p><h2>{page === "about" ? "About Us content" : "Contact page content"}</h2><p>Update the text shown below the page hero.</p></div></div>
      <div className="admin-form-fields admin-page-copy-fields">
        {fields.map(([key, label]) => (
          <TextField key={key} label={label} value={config[key]} onChange={(value) => update(key, value)} multiline={key.toLowerCase().includes("copy")} />
        ))}
      </div>
      {page === "contact" && (
        <>
          <div className="admin-panel">
            <div className="admin-panel-heading"><div><p className="admin-eyebrow">Contact channels</p><h2>Public contact details</h2><p>These details are used by the trip form, contact page and Instagram link.</p></div></div>
            <div className="admin-form-fields admin-page-copy-fields">
              {contactFields.map(([key, label, type]) => (
                <TextField key={key} label={label} type={type} value={config[key]} onChange={(value) => update(key, value)} />
              ))}
            </div>
          </div>
          <ContactFormFieldsEditor
            fields={Array.isArray(config.formFields) ? config.formFields : []}
            onChange={(formFields) => onChange((draft) => {
              draft.siteContent.contact.formFields = formFields;
            })}
          />
        </>
      )}
    </div>
  );
}

function SiteCopyEditor({ content, onChange }) {
  const branding = content.siteContent.branding;
  const presentation = content.siteContent.presentation;
  const calendarMonths = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
  ];
  const fields = [
    {
      title: "Homepage sections",
      items: [
        ["home", "domesticAction", "Domestic hero button"],
        ["home", "pilgrimageHeroAction", "Pilgrimage hero button"],
        ["home", "packagesEyebrow", "Packages eyebrow"],
        ["home", "packagesTitle", "Packages heading"],
        ["home", "packagesAction", "Packages action text"],
        ["home", "destinationsEyebrow", "Destinations eyebrow"],
        ["home", "destinationsTitle", "Destinations heading"],
        ["home", "destinationsAction", "Destinations button"],
        ["home", "searchResultsEyebrow", "Search results eyebrow template"],
        ["home", "pilgrimageEyebrow", "Pilgrimage eyebrow"],
        ["home", "pilgrimageTitle", "Pilgrimage heading"],
        ["home", "pilgrimageCopy", "Pilgrimage promotional text", true],
        ["home", "pilgrimageAction", "Pilgrimage button"],
        ["home", "regionsEyebrow", "Regions eyebrow"],
        ["home", "regionsTitle", "Regions heading"],
        ["home", "seasonsEyebrow", "Seasons eyebrow"],
        ["home", "seasonsTitle", "Seasons heading"],
        ["home", "whyTitle", "Why choose heading"],
        ["home", "contactTitle", "Contact banner heading"],
        ["home", "contactCopy", "Contact banner text", true],
      ],
    },
    {
      title: "Domestic and pilgrimage pages",
      items: [
        ["domestic", "listEyebrow", "Domestic list eyebrow"],
        ["domestic", "listTitle", "Domestic list heading"],
        ["domestic", "searchEyebrow", "Domestic search eyebrow template"],
        ["domestic", "searchTitle", "Domestic search heading template"],
        ["domestic", "promoEyebrow", "Domestic promotion eyebrow"],
        ["domestic", "promoTitle", "Domestic promotion heading"],
        ["domestic", "promoCopy", "Domestic promotion text", true],
        ["domestic", "promoAction", "Domestic promotion button"],
        ["pilgrimage", "listEyebrow", "Pilgrimage list eyebrow"],
        ["pilgrimage", "listTitle", "Pilgrimage list heading"],
        ["pilgrimage", "filteredTitle", "Filtered pilgrimage heading template"],
      ],
    },
    {
      title: "Region and season page templates",
      items: [
        ["region", "heroEyebrow", "Region hero eyebrow"],
        ["region", "heroTitleSuffix", "Region hero title suffix"],
        ["region", "heroCopyPrefix", "Region hero supporting text prefix"],
        ["region", "listEyebrow", "Region list eyebrow template"],
        ["region", "listTitle", "Region list heading template"],
        ["region", "filteredTitle", "Filtered region heading template"],
        ["season", "heroEyebrow", "Season hero eyebrow"],
        ["season", "heroCopyPrefix", "Season hero supporting text prefix"],
        ["season", "listTitle", "Season list heading template"],
        ["season", "spiritualTitle", "Spiritual season heading"],
        ["season", "filteredTitle", "Filtered season heading template"],
      ],
    },
    {
      title: "About and contact labels",
      items: [
        ["about", "action", "About page button"],
        ["contact", "emailLabel", "Email label"],
        ["contact", "whatsappLabel", "WhatsApp label"],
        ["contact", "instagramLabel", "Instagram label"],
        ["contact", "instagramAction", "Instagram link text"],
      ],
    },
  ];
  const update = (path, value) => onChange((draft) => {
    let target = draft.siteContent;
    for (const part of path.slice(0, -1)) target = target[part];
    target[path[path.length - 1]] = value;
  });
  const updateFeature = (index, key, value) => onChange((draft) => {
    draft.siteContent.presentation.features[index] = {
      ...draft.siteContent.presentation.features[index],
      [key]: value,
    };
  });

  return (
    <div className="admin-page-content">
      <div className="admin-panel">
        <div className="admin-panel-heading">
          <div><p className="admin-eyebrow">Brand identity</p><h2>Website branding</h2><p>Update the public logo, wordmark and footer identity.</p></div>
        </div>
        <div className="admin-form-grid admin-site-copy-grid">
          <div className="admin-form-fields">
            <TextField label="Wordmark" value={branding.wordmark} onChange={(value) => update(["branding", "wordmark"], value)} required />
            <TextField label="Wordmark accent" value={branding.wordmarkAccent} onChange={(value) => update(["branding", "wordmarkAccent"], value)} />
            <TextField label="Tagline" value={branding.tagline} onChange={(value) => update(["branding", "tagline"], value)} />
            <TextField label="Header button" value={branding.headerCta} onChange={(value) => update(["branding", "headerCta"], value)} />
            <TextField label="Footer motto" value={branding.footerMotto} onChange={(value) => update(["branding", "footerMotto"], value)} />
          </div>
          <div className="admin-form-fields">
            <TextField label="Logo image URL" value={branding.logoUrl} onChange={(value) => update(["branding", "logoUrl"], value)} />
            <TextField label="Logo description" value={branding.logoAlt} onChange={(value) => update(["branding", "logoAlt"], value)} />
            <TextField label="Facebook page URL" type="url" value={branding.facebookUrl} onChange={(value) => update(["branding", "facebookUrl"], value)} />
          </div>
        </div>
      </div>

      <div className="admin-panel">
        <div className="admin-panel-heading">
          <div><p className="admin-eyebrow">Navigation</p><h2>Public navigation labels</h2><p>Page routes remain unchanged; only the visible link text is editable.</p></div>
        </div>
        <div className="admin-form-grid admin-site-copy-grid">
          {Object.entries(presentation.navigation).map(([key, value]) => (
            <TextField key={key} label={`${key.charAt(0).toUpperCase()}${key.slice(1)} link`} value={value} onChange={(next) => update(["presentation", "navigation", key], next)} />
          ))}
        </div>
      </div>

      {fields.map((group) => (
        <div className="admin-panel" key={group.title}>
          <div className="admin-panel-heading">
            <div><p className="admin-eyebrow">Editable website text</p><h2>{group.title}</h2><p>Edits are saved to TiDB and published when you save changes.</p></div>
          </div>
          <div className="admin-form-grid admin-site-copy-grid">
            {group.items.map(([section, key, label, multiline]) => (
              <TextField
                key={`${section}.${key}`}
                label={label}
                value={presentation[section][key]}
                onChange={(value) => update(["presentation", section, key], value)}
                multiline={multiline === true}
              />
            ))}
          </div>
        </div>
      ))}

      <div className="admin-panel">
        <div className="admin-panel-heading">
          <div><p className="admin-eyebrow">Trip search</p><h2>Month-to-season mapping</h2><p>Enter the season tag used by trips for each month. Leave blank to search without a season filter.</p></div>
        </div>
        <div className="admin-month-map-grid">
          {calendarMonths.map((month) => (
            <TextField
              key={month}
              label={month}
              value={presentation.monthToSeason[month]}
              onChange={(value) => update(["presentation", "monthToSeason", month], value)}
              placeholder="Matches trip season tags"
            />
          ))}
        </div>
      </div>

      <div className="admin-panel admin-contact-form-fields">
        <div className="admin-panel-heading">
          <div><p className="admin-eyebrow">Shared feature list</p><h2>Why choose us</h2><p>These feature cards appear on the homepage and About page.</p></div>
          <button type="button" className="admin-secondary-button" onClick={() => onChange((draft) => {
            draft.siteContent.presentation.features.push({ icon: "compass", title: "", description: "" });
          })}><Plus size={14} /> Add feature</button>
        </div>
        {presentation.features.map((feature, index) => (
          <div className="admin-contact-field-card" key={`feature-${index}`}>
            <div className="admin-contact-field-controls admin-feature-controls">
              <TextField label="Feature heading" value={feature.title} onChange={(value) => updateFeature(index, "title", value)} required />
              <TextField label="Feature text" value={feature.description} onChange={(value) => updateFeature(index, "description", value)} multiline />
              <label className="admin-field">
                <span>Icon</span>
                <select value={feature.icon} onChange={(event) => updateFeature(index, "icon", event.target.value)}>
                  <option value="compass">Compass</option>
                  <option value="mountain">Mountain</option>
                  <option value="shield">Shield</option>
                  <option value="heart">Heart</option>
                  <option value="sun">Sun</option>
                  <option value="flower">Flower</option>
                </select>
              </label>
              <button type="button" className="admin-secondary-button admin-remove-field" onClick={() => onChange((draft) => {
                draft.siteContent.presentation.features.splice(index, 1);
              })}><Trash2 size={14} /> Remove</button>
            </div>
          </div>
        ))}
        {!presentation.features.length && <p className="admin-empty">No feature cards. Add one to show it on the website.</p>}
      </div>
    </div>
  );
}

function AdminProfileModal({ profile, onClose }) {
  const [loginId, setLoginId] = useState(profile.loginId || "");
  const [name, setName] = useState(profile.name || "");
  const [email, setEmail] = useState(profile.email || "");
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState("");
  const [profileNotice, setProfileNotice] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const closeOnEscape = (event) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, []);

  const saveProfile = async (event) => {
    event.preventDefault();
    setProfileError("");
    setProfileNotice("");
    setSavingProfile(true);
    try {
      const savedProfile = await requestJson(`${API_BASE}/admin/profile`, {
        method: "PUT",
        body: JSON.stringify({ loginId, name, email }),
      });
      setLoginId(savedProfile.loginId);
      setName(savedProfile.name);
      setEmail(savedProfile.email);
      setProfileNotice("Admin profile updated successfully.");
    } catch (saveError) {
      setProfileError(saveError.message);
    } finally {
      setSavingProfile(false);
    }
  };

  const savePassword = async (event) => {
    event.preventDefault();
    setError("");
    setNotice("");
    if (newPassword !== confirmPassword) {
      setError("New password and confirmation do not match.");
      return;
    }

    setSaving(true);
    try {
      await requestJson(`${API_BASE}/admin/password`, {
        method: "PUT",
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setNotice("Password updated successfully.");
    } catch (saveError) {
      setError(saveError.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="admin-profile-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section className="admin-profile-card" role="dialog" aria-modal="true" aria-labelledby="admin-profile-title">
        <button className="admin-profile-close" type="button" onClick={onClose} aria-label="Close admin profile">
          <X size={18} />
        </button>
        <span className="admin-profile-icon"><UserRound size={21} /></span>
        <p className="admin-eyebrow">Admin account</p>
        <h2 id="admin-profile-title">Profile details</h2>
        <div className="admin-profile-login">
          <span>Login ID</span>
          <strong>{loginId}</strong>
        </div>
        <form className="admin-profile-form" onSubmit={saveProfile}>
          <h3>Admin contact details</h3>
          <label className="admin-field">
            Admin login ID
            <input
              type="text"
              autoComplete="username"
              maxLength={120}
              required
              value={loginId}
              onChange={(event) => setLoginId(event.target.value)}
            />
          </label>
          <label className="admin-field">
            Admin name
            <input
              type="text"
              autoComplete="name"
              maxLength={120}
              required
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="admin-field">
            Admin email
            <input
              type="email"
              autoComplete="email"
              maxLength={254}
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </label>
          <p className="admin-profile-hint">Use the Admin mailbox, not the sender address. Password reset instructions go here.</p>
          {profileError && <p className="admin-error" role="alert">{profileError}</p>}
          {profileNotice && <p className="admin-profile-success" role="status">{profileNotice}</p>}
          <button className="admin-primary-button" type="submit" disabled={savingProfile}>
            {savingProfile ? "Saving…" : "Save profile"}
          </button>
        </form>
        <form className="admin-profile-form" onSubmit={savePassword}>
          <h3>Change password</h3>
          <label className="admin-field">
            Current password
            <input
              type="password"
              autoComplete="current-password"
              maxLength={128}
              required
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
            />
          </label>
          <label className="admin-field">
            New password
            <input
              type="password"
              autoComplete="new-password"
              minLength={12}
              maxLength={128}
              required
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
            />
          </label>
          <label className="admin-field">
            Confirm new password
            <input
              type="password"
              autoComplete="new-password"
              minLength={12}
              maxLength={128}
              required
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
            />
          </label>
          <p className="admin-profile-hint">Use at least 12 characters. Your password is stored as a secure hash.</p>
          {error && <p className="admin-error" role="alert">{error}</p>}
          {notice && <p className="admin-profile-success" role="status">{notice}</p>}
          <button className="admin-primary-button" type="submit" disabled={saving}>
            {saving ? "Saving…" : "Save password"}
          </button>
        </form>
      </section>
    </div>
  );
}

function AdminPortal() {
  const [status, setStatus] = useState("checking");
  const [content, setContent] = useState(null);
  const [states, setStates] = useState([]);
  const [attractions, setAttractions] = useState({});
  const [leads, setLeads] = useState([]);
  const [retryingLeadId, setRetryingLeadId] = useState("");
  const [activePage, setActivePage] = useState("overview");
  const [stateFilter, setStateFilter] = useState("");
  const [editor, setEditor] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pageError, setPageError] = useState("");
  const [notice, setNotice] = useState("");
  const [profile, setProfile] = useState(null);
  const [profileLoading, setProfileLoading] = useState(false);
  const [backups, setBackups] = useState([]);
  const [backupRetentionCount, setBackupRetentionCount] = useState(10);
  const [backupLoading, setBackupLoading] = useState(false);
  const [backupAction, setBackupAction] = useState("");
  const [restoreTarget, setRestoreTarget] = useState(null);
  const [restoreConfirmation, setRestoreConfirmation] = useState("");
  const [analyticsRange, setAnalyticsRange] = useState(() => {
    const to = new Date();
    const from = new Date(to.getTime() - 29 * 24 * 60 * 60 * 1000);
    return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
  });
  const [analyticsInterval, setAnalyticsInterval] = useState("daily");
  const [analyticsData, setAnalyticsData] = useState(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);
  const [analyticsError, setAnalyticsError] = useState("");

  const loadLeads = async () => {
    const nextLeads = await requestJson(`${API_BASE}/admin/leads`);
    setLeads(nextLeads);
    return nextLeads;
  };

  const retryLeadEmail = async (lead) => {
    setRetryingLeadId(lead.id);
    setPageError("");
    setNotice("");
    try {
      await requestJson(`${API_BASE}/admin/leads/${lead.id}/retry-email`, { method: "POST" });
      await loadLeads();
      setNotice("Email retry completed. Review the updated notification status.");
    } catch (error) {
      setPageError(error.message);
    } finally {
      setRetryingLeadId("");
    }
  };

  const loadBackups = async () => {
    setBackupLoading(true);
    try {
      const result = await requestJson(`${API_BASE}/admin/database-backups`);
      setBackups(result.backups);
      setBackupRetentionCount(result.retentionCount);
      return result;
    } finally {
      setBackupLoading(false);
    }
  };

  const loadContent = async () => {
    const portalData = await requestJson(`${API_BASE}/admin/portal-data`);
    setContent(portalData.content);
    setStates(portalData.states);
    setAttractions(portalData.attractions);
    setLeads(portalData.leads);
  };

  useEffect(() => {
    let active = true;
    requestJson(`${API_BASE}/admin/session`)
      .then(async () => {
        if (!active) return;
        await loadContent();
        if (active) setStatus("authenticated");
      })
      .catch((error) => {
        if (!active) return;
        if (error.message.includes("sign in")) setStatus("unauthenticated");
        else {
          setPageError(error.message);
          setStatus("error");
        }
      });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (status !== "authenticated" || activePage !== "backups") return;
    let active = true;
    setBackupLoading(true);
    requestJson(`${API_BASE}/admin/database-backups`)
      .then((result) => {
        if (!active) return;
        setBackups(result.backups);
        setBackupRetentionCount(result.retentionCount);
      })
      .catch((error) => {
        if (active) setPageError(error.message);
      })
      .finally(() => {
        if (active) setBackupLoading(false);
      });
    return () => { active = false; };
  }, [activePage, status]);

  useEffect(() => {
    if (status !== "authenticated" || activePage !== "analytics") return;
    let active = true;
    const query = new URLSearchParams({
      from: analyticsRange.from,
      to: analyticsRange.to,
      interval: analyticsInterval,
    });
    setAnalyticsLoading(true);
    setAnalyticsError("");
    requestJson(`${API_BASE}/admin/analytics?${query}`)
      .then((result) => {
        if (active) setAnalyticsData(result);
      })
      .catch((error) => {
        if (active) setAnalyticsError(error.message);
      })
      .finally(() => {
        if (active) setAnalyticsLoading(false);
      });
    return () => { active = false; };
  }, [activePage, status, analyticsRange.from, analyticsRange.to, analyticsInterval]);

  const counts = useMemo(() => ({
    destinations: content?.destinations?.length || 0,
    pilgrimages: content?.pilgrimages?.length || 0,
    slides: content?.siteContent?.home?.slides?.length || 0,
  }), [content]);
  const activePageLabel = navItems.find((item) => item.id === activePage)?.label || "Admin content";
  const analyticsPeak = Math.max(1, ...(analyticsData?.timeline || []).map((item) => item.visitors));

  const mutateContent = (mutator) => {
    setContent((current) => {
      if (!current) return current;
      const next = JSON.parse(JSON.stringify(current));
      mutator(next);
      return next;
    });
    setDirty(true);
    setNotice("");
  };

  const persistContent = async (nextContent, successMessage) => {
    setSaving(true);
    setPageError("");
    setNotice("");
    try {
      const saved = await requestJson(`${API_BASE}/admin/content`, {
        method: "PUT",
        body: JSON.stringify(nextContent),
      });
      setContent(saved);
      setDirty(false);
      setNotice(successMessage);
      if (typeof BroadcastChannel === "function") {
        const channel = new BroadcastChannel("seasonsights-content");
        channel.postMessage({ type: "content-updated" });
        channel.close();
      }
      return saved;
    } finally {
      setSaving(false);
    }
  };

  const uploadMedia = async (file) => {
    if (file.size > 25 * 1024 * 1024) throw new Error("Choose a media file smaller than 25 MB.");
    const fileSha256 = await calculateFileSha256(file);
    const session = await retryChunkedRequest(() => requestJson(`${API_BASE}/admin/uploads/init`, {
      method: "POST",
      body: JSON.stringify({
        contentType: file.type,
        byteLength: file.size,
        sha256: fileSha256,
      }),
    }));
    const chunkCount = Math.ceil(file.size / CHUNKED_UPLOAD_CHUNK_BYTES);
    for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
      const start = chunkIndex * CHUNKED_UPLOAD_CHUNK_BYTES;
      const chunk = new Uint8Array(await file.slice(start, start + CHUNKED_UPLOAD_CHUNK_BYTES).arrayBuffer());
      const digest = await crypto.subtle.digest("SHA-256", chunk);
      const chunkSha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
      await retryChunkedRequest(() => requestJson(`${API_BASE}/admin/uploads/chunk`, {
        method: "POST",
        body: JSON.stringify({
          uploadId: session.uploadId,
          chunkIndex,
          sha256: chunkSha256,
          data: bytesToBase64(chunk),
        }),
      }));
    }
    const result = await retryChunkedRequest(() => requestJson(`${API_BASE}/admin/uploads/complete`, {
      method: "POST",
      body: JSON.stringify({
        uploadId: session.uploadId,
        sha256: fileSha256,
      }),
    }));
    return result.url;
  };

  const saveAll = async () => {
    if (!content) return;
    try {
      await persistContent(content, `${activePageLabel} changes saved successfully.`);
    } catch (error) {
      setPageError(error.message);
    }
  };

  const logout = async () => {
    try {
      await requestJson(`${API_BASE}/admin/logout`, { method: "POST" });
      setStatus("unauthenticated");
      setContent(null);
      setDirty(false);
    } catch (error) {
      setPageError(error.message);
    }
  };

  const openProfile = async () => {
    setPageError("");
    setProfileLoading(true);
    try {
      setProfile(await requestJson(`${API_BASE}/admin/profile`));
    } catch (error) {
      setPageError(error.message);
    } finally {
      setProfileLoading(false);
    }
  };

  const createBackup = async () => {
    setBackupAction("create");
    setPageError("");
    setNotice("");
    try {
      const backup = await requestJson(`${API_BASE}/admin/database-backups`, { method: "POST" });
      await loadBackups();
      setNotice(`Version ${backup.version} backup created and integrity verified: ${backup.id}`);
    } catch (error) {
      setPageError(error.message);
    } finally {
      setBackupAction("");
    }
  };

  const downloadBackup = async (backup) => {
    setBackupAction(`download:${backup.id}`);
    setPageError("");
    try {
      await downloadFile(
        `${API_BASE}/admin/database-backups/${encodeURIComponent(backup.id)}/download`,
        `${backup.id}.json`,
      );
    } catch (error) {
      setPageError(error.message);
    } finally {
      setBackupAction("");
    }
  };

  const restoreBackup = async (event) => {
    event.preventDefault();
    if (!restoreTarget) return;
    setBackupAction(`restore:${restoreTarget.id}`);
    setPageError("");
    setNotice("");
    try {
      const result = await requestJson(
        `${API_BASE}/admin/database-backups/${encodeURIComponent(restoreTarget.id)}/restore`,
        {
          method: "POST",
          body: JSON.stringify({ confirmation: restoreConfirmation }),
        },
      );
      setRestoreTarget(null);
      setRestoreConfirmation("");
      const mediaNotice = result.mediaRestored
        ? " Media assets were restored."
        : " This v1/v2 backup contains no media; current media tables were left unchanged.";
      setNotice(`Restore completed. Safety backup created: ${result.safetyBackup.id}.${mediaNotice}`);
      try {
        await Promise.all([loadContent(), loadBackups()]);
      } catch (error) {
        setPageError(`Restore completed, but the Admin view could not refresh: ${error.message}`);
      }
    } catch (error) {
      setPageError(error.message);
    } finally {
      setBackupAction("");
    }
  };

  const saveDestination = async (value) => {
    const nextContent = JSON.parse(JSON.stringify(content));
    const index = nextContent.destinations.findIndex((place) => place.id === value.id);
    const saved = { ...value };
    delete saved.tagsText;
    delete saved.seasonsText;
    delete saved.highlightsText;
    delete saved.itineraryText;
    if (index < 0) nextContent.destinations.unshift(saved);
    else nextContent.destinations[index] = saved;
    await persistContent(nextContent, `Domestic trip “${value.name}” and its prices saved successfully.`);
    setEditor(null);
  };

  const savePilgrimage = async (value) => {
    const nextContent = JSON.parse(JSON.stringify(content));
    const index = nextContent.pilgrimages.findIndex((place) => place.id === value.id);
    const saved = { ...value };
    delete saved.highlightsText;
    delete saved.itineraryText;
    if (index < 0) nextContent.pilgrimages.unshift(saved);
    else nextContent.pilgrimages[index] = saved;
    await persistContent(nextContent, `Pilgrimage “${value.name}” and its prices saved successfully.`);
    setEditor(null);
  };

  const deleteTrip = async (type, trip) => {
    if (!window.confirm(`Remove "${trip.name}" from the website?`)) return;
    const nextContent = JSON.parse(JSON.stringify(content));
    const key = type === "domestic" ? "destinations" : "pilgrimages";
    nextContent[key] = nextContent[key].filter((item) => item.id !== trip.id);
    try {
      await persistContent(nextContent, `Removed “${trip.name}” and saved the ${type} trip list.`);
    } catch (error) {
      setPageError(error.message);
    }
  };

  const addCatalogRecord = (collection) => {
    const item = {
      id: `${collection.slice(0, -1)}-${Date.now()}`,
      image: "",
      highlights: [],
    };
    if (collection === "packages") {
      item.title = "";
      item.description = "";
      item.label = "";
      item.href = "";
      item.icon = "mountain";
      item.theme = "teal";
    } else {
      item.name = "";
      item.places = "";
      if (collection === "seasons") {
        item.icon = "sun";
        item.color = "sun";
      }
    }
    setEditor({ type: "catalog", collection, item });
  };

  const editCatalogRecord = (collection, item) => {
    setEditor({ type: "catalog", collection, item });
  };

  const saveCatalogRecord = async (collection, originalId, value) => {
    const nextContent = JSON.parse(JSON.stringify(content));
    const normalized = { ...value, id: String(value.id || "").trim() };
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(normalized.id)) {
      throw new Error("Use a lowercase ID containing letters, numbers and single hyphens.");
    }
    const records = nextContent[collection];
    const currentIndex = records.findIndex((item) => item.id === originalId);
    if (records.some((item, index) => item.id === normalized.id && index !== currentIndex)) {
      throw new Error(`A ${collection.slice(0, -1)} with this ID already exists.`);
    }

    if (collection === "regions" && currentIndex >= 0) {
      const previousName = records[currentIndex].name;
      if (previousName !== normalized.name) {
        for (const trip of [...nextContent.destinations, ...nextContent.pilgrimages]) {
          if (trip.region === previousName) trip.region = normalized.name;
        }
      }
      if (collection === "seasons" && currentIndex >= 0) {
        const previousSeason = records[currentIndex];
        const previousAliases = new Set([
          previousSeason.id,
          previousSeason.name,
          String(previousSeason.name || "").split(" ")[0],
        ].map((part) => String(part || "").toLowerCase()));
        const nextTag = String(normalized.name || "").split(" ")[0] || normalized.id;
        for (const trip of nextContent.destinations) {
          const tripSeasons = trip.seasons || [trip.season].filter(Boolean);
          const nextSeasons = tripSeasons.map((season) => (
            previousAliases.has(String(season).toLowerCase()) ? nextTag : season
          ));
          if (trip.season && previousAliases.has(String(trip.season).toLowerCase())) trip.season = nextTag;
          if (Array.isArray(trip.seasons)) trip.seasons = [...new Set(nextSeasons)];
        }
      }
    }
    if (collection !== "packages" && originalId !== normalized.id) {
      const pagesKey = collection === "regions" ? "regionPages" : "seasonPages";
      const pages = nextContent.siteContent[pagesKey] || {};
      if (pages[originalId]) {
        pages[normalized.id] = pages[originalId];
        delete pages[originalId];
      }
    }
    if (currentIndex < 0) records.unshift(normalized);
    else records[currentIndex] = normalized;

    await persistContent(
      nextContent,
      `${normalized.title || normalized.name} saved and published.`,
    );
    setEditor(null);
  };

  const deleteCatalogRecord = async (collection, item) => {
    const label = item.title || item.name;
    if (!window.confirm(`Delete "${label}" from the website?`)) return;
    const nextContent = JSON.parse(JSON.stringify(content));
    nextContent[collection] = nextContent[collection].filter((record) => record.id !== item.id);
    if (collection !== "packages") {
      const pagesKey = collection === "regions" ? "regionPages" : "seasonPages";
      if (nextContent.siteContent[pagesKey]) delete nextContent.siteContent[pagesKey][item.id];
    }
    try {
      await persistContent(nextContent, `${label} deleted and the website updated.`);
    } catch (error) {
      setPageError(error.message);
    }
  };

  const filteredTrips = (items) => items.filter((trip) => !stateFilter || trip.state === stateFilter);

  if (status === "checking") {
    return <main className="admin-loading"><span className="admin-spinner" /> Checking admin access…</main>;
  }
  if (status === "unauthenticated") {
    return <main className="admin-login-page"><AdminLoginForm onAuthenticated={async () => {
      setStatus("checking");
      setPageError("");
      try {
        await loadContent();
        setStatus("authenticated");
      } catch (error) {
        setPageError(error.message);
        setStatus("error");
      }
    }} /></main>;
  }
  if (status === "error") {
    return <main className="admin-login-page"><div className="admin-login-card"><h1>Admin portal unavailable</h1><p className="admin-error" role="alert">{pageError}</p><a className="admin-back-link" href="/">Back to website</a></div></main>;
  }
  if (!content) return <main className="admin-loading"><span className="admin-spinner" /> Loading content…</main>;

  const editHome = (item) => editCatalogRecord("packages", item);

  return (
    <div className="admin-shell">
      <aside className="admin-sidebar">
        <a className="admin-sidebar-brand" href="/" aria-label="SeasonSights website">
          <img src="/images/season-sights-logo.jpeg" alt="SeasonSights" />
          <span>ADMIN PORTAL</span>
        </a>
        <nav className="admin-side-nav" aria-label="Admin sections">
          {navItems.map(({ id, label, icon: Icon }) => (
            <button key={id} className={activePage === id ? "active" : ""} onClick={() => { setActivePage(id); setEditor(null); setPageError(""); }}>
              <Icon size={17} /> {label} {activePage === id && <ArrowUpRight size={14} />}
            </button>
          ))}
        </nav>
        <div className="admin-sidebar-bottom">
          <span><span className="admin-status-dot" /> Admin session active</span>
          <div className="admin-account-actions">
            <button className="admin-profile-trigger" type="button" onClick={openProfile} disabled={profileLoading}>
              <UserRound size={15} /> {profileLoading ? "Loading…" : "Profile"}
            </button>
            <button type="button" onClick={logout}><LogOut size={15} /> Sign out</button>
          </div>
        </div>
      </aside>

      <main className="admin-main">
        <header className="admin-topbar">
          <div><p className="admin-eyebrow">SeasonSights content management</p><h1>{navItems.find((item) => item.id === activePage)?.label}</h1></div>
          <div className="admin-top-actions">
            <a className="admin-secondary-button" href="/" target="_blank" rel="noreferrer">View website <ArrowUpRight size={14} /></a>
            {!["destination", "pilgrimage", "catalog"].includes(editor?.type) && (
              <button className={`admin-save-button${dirty ? " has-changes" : ""}`} onClick={saveAll} disabled={!dirty || saving}>
                <Save size={16} /> {saving ? "Saving…" : dirty ? "Save changes" : "All changes saved"}
              </button>
            )}
          </div>
        </header>

        {pageError && <p className="admin-alert" role="alert">{pageError}</p>}
        {notice && <p className="admin-notice" role="status">{notice}</p>}
        {dirty && <div className="admin-unsaved-banner"><span>Unsaved edits</span> These changes are not live yet. Save changes to publish them.</div>}

        {activePage === "overview" && (
          <section className="admin-overview">
            <div className="admin-welcome-panel">
              <div><p className="admin-eyebrow">Welcome back</p><h2>Make every journey yours.</h2><p>Manage your travel cards, hero photos and page copy from one place.</p></div>
              <img src="/images/season-sights-logo.jpeg" alt="" />
            </div>
            <div className="admin-stat-grid">
              <button onClick={() => setActivePage("destinations")}><span className="admin-stat-icon"><Map size={19} /></span><strong>{counts.destinations}</strong><small>Domestic destinations</small><span className="admin-stat-link">Manage trips <ArrowUpRight size={13} /></span></button>
              <button onClick={() => setActivePage("pilgrimages")}><span className="admin-stat-icon saffron"><Flower2 size={19} /></span><strong>{counts.pilgrimages}</strong><small>Pilgrimage packages</small><span className="admin-stat-link">Manage yatras <ArrowUpRight size={13} /></span></button>
              <button onClick={() => setActivePage("heroes")}><span className="admin-stat-icon"><ImagePlus size={19} /></span><strong>{counts.slides}</strong><small>Homepage hero slides</small><span className="admin-stat-link">Edit hero media <ArrowUpRight size={13} /></span></button>
            </div>
            <div className="admin-panel admin-quick-actions">
              <div className="admin-panel-heading"><div><p className="admin-eyebrow">Quick access</p><h2>Website sections</h2></div></div>
              <div className="admin-quick-grid">
                {navItems.filter((item) => item.id !== "overview").map(({ id, label, icon: Icon }) => <button key={id} onClick={() => setActivePage(id)}><Icon size={18} /><span>{label}</span><ArrowUpRight size={14} /></button>)}
              </div>
            </div>
          </section>
        )}

        {activePage === "analytics" && (
          <section className="admin-page-content">
            <div className="admin-panel">
              <div className="admin-panel-heading">
                <div>
                  <p className="admin-eyebrow">Privacy-conscious visitor metrics</p>
                  <h2>Website analytics</h2>
                  <p>Visitors are anonymous browser sessions; unique visitors are anonymous browser IDs. No contact or form data is collected.</p>
                </div>
                <div className="admin-analytics-filters">
                  <label className="admin-field">From
                    <input type="date" value={analyticsRange.from} onChange={(event) => setAnalyticsRange((range) => ({ ...range, from: event.target.value }))} />
                  </label>
                  <label className="admin-field">To
                    <input type="date" value={analyticsRange.to} onChange={(event) => setAnalyticsRange((range) => ({ ...range, to: event.target.value }))} />
                  </label>
                  <label className="admin-field">Chart interval
                    <select value={analyticsInterval} onChange={(event) => setAnalyticsInterval(event.target.value)}>
                      <option value="daily">Daily</option>
                      <option value="weekly">Weekly</option>
                      <option value="monthly">Monthly</option>
                    </select>
                  </label>
                </div>
              </div>
              {analyticsError && <p className="admin-alert" role="alert">{analyticsError}</p>}
              {analyticsLoading && !analyticsData ? (
                <div className="admin-loading"><span className="admin-spinner" /> Loading analytics…</div>
              ) : analyticsData ? (
                <>
                  <div className="admin-analytics-stats">
                    <article><span><Activity size={17} /></span><strong>{formatAnalyticsCount(analyticsData.totals.totalVisitors)}</strong><small>Total Visitors · sessions</small></article>
                    <article><span><UserRound size={17} /></span><strong>{formatAnalyticsCount(analyticsData.totals.uniqueVisitors)}</strong><small>Unique Visitors</small></article>
                    <article><span><Eye size={17} /></span><strong>{formatAnalyticsCount(analyticsData.totals.pageViews)}</strong><small>Page Views</small></article>
                  </div>
                  <div className="admin-panel admin-analytics-chart-panel">
                    <div className="admin-panel-heading">
                      <div><p className="admin-eyebrow">{analyticsData.interval} visitors</p><h2>Visitor activity</h2></div>
                      <span className="admin-analytics-chart-legend"><i /> Visitors</span>
                    </div>
                    {analyticsData.timeline.length ? (
                      <div className="admin-analytics-chart" role="img" aria-label={`${analyticsData.interval} visitor sessions and page views`}>
                        {analyticsData.timeline.map((item) => {
                          return (
                            <div className="admin-analytics-chart-bar" key={item.period} title={`${item.period}: ${item.visitors} visitors, ${item.pageViews} page views`}>
                              <div><i style={{ height: `${Math.max(3, (item.visitors / analyticsPeak) * 100)}%` }} /></div>
                              <small>{formatAnalyticsPeriod(item.period, analyticsData.interval)}</small>
                            </div>
                          );
                        })}
                      </div>
                    ) : <p className="admin-empty">No visitor activity in this date range.</p>}
                  </div>
                  <div className="admin-analytics-grid">
                    <div className="admin-panel">
                      <div className="admin-panel-heading"><div><p className="admin-eyebrow">By page views</p><h2>Popular pages</h2></div></div>
                      {analyticsData.popularPages.length ? (
                        <ol className="admin-analytics-list">
                          {analyticsData.popularPages.map((item) => <li key={item.path}><div><strong>{item.title || item.path}</strong><small>{item.path}</small></div><b>{formatAnalyticsCount(item.pageViews)} views</b></li>)}
                        </ol>
                      ) : <p className="admin-empty">No page views in this date range.</p>}
                    </div>
                    <div className="admin-panel">
                      <div className="admin-panel-heading"><div><p className="admin-eyebrow">Trip detail visits</p><h2>Popular destinations</h2></div></div>
                      {analyticsData.popularDestinations.length ? (
                        <ol className="admin-analytics-list">
                          {analyticsData.popularDestinations.map((item) => {
                            const trips = item.type === "pilgrimage" ? content.pilgrimages : content.destinations;
                            const trip = trips.find((candidate) => String(candidate.id) === item.id);
                            return <li key={`${item.type}:${item.id}`}><div><strong>{trip?.name || trip?.title || "Destination"}</strong><small>{item.type === "pilgrimage" ? "Pilgrimage" : "Domestic"}</small></div><b>{formatAnalyticsCount(item.pageViews)} views</b></li>;
                          })}
                        </ol>
                      ) : <p className="admin-empty">No destination detail views in this date range.</p>}
                    </div>
                    <div className="admin-panel">
                      <div className="admin-panel-heading"><div><p className="admin-eyebrow">Referring domains</p><h2>Traffic sources</h2></div></div>
                      {analyticsData.trafficSources.length ? (
                        <ol className="admin-analytics-list">
                          {analyticsData.trafficSources.map((item) => <li key={item.source}><div><strong>{item.source}</strong><small>{formatAnalyticsCount(item.visitors)} sessions</small></div><b>{formatAnalyticsCount(item.pageViews)} views</b></li>)}
                        </ol>
                      ) : <p className="admin-empty">No traffic source data in this date range.</p>}
                    </div>
                    <div className="admin-panel">
                      <div className="admin-panel-heading"><div><p className="admin-eyebrow">Visitor sessions</p><h2>Device breakdown</h2></div></div>
                      {analyticsData.deviceBreakdown.length ? (
                        <ol className="admin-analytics-list">
                          {analyticsData.deviceBreakdown.map((item) => <li key={item.device}><div><strong>{item.device.charAt(0).toUpperCase() + item.device.slice(1)}</strong><small>{formatAnalyticsCount(item.visitors)} sessions</small></div><b>{formatAnalyticsCount(item.pageViews)} views</b></li>)}
                        </ol>
                      ) : <p className="admin-empty">No device data in this date range.</p>}
                    </div>
                  </div>
                </>
              ) : (
                !analyticsLoading && <p className="admin-empty">No analytics data is available.</p>
              )}
            </div>
          </section>
        )}

        {activePage === "home" && (
          <section className="admin-page-content">
            <HeroEditor page="home" content={content} onUpload={uploadMedia} onChange={mutateContent} />
            <div className="admin-panel">
              <div className="admin-panel-heading"><div><p className="admin-eyebrow">Homepage packages</p><h2>Explore Our Packages cards</h2><p>Edit the cards linking to domestic and pilgrimage journeys.</p></div></div>
              <div className="admin-package-edit-grid">
                {content.packages.map((item) => <article key={item.id}><img src={item.image} alt="" /><div><strong>{item.title}</strong><small>{item.description}</small><button className="admin-secondary-button" onClick={() => editHome(item)}><Pencil size={14} /> Edit card</button></div></article>)}
              </div>
            </div>
          </section>
        )}

        {activePage === "catalogs" && (
          <section className="admin-page-content">
            <CatalogManager
              eyebrow="Homepage cards"
              title="Packages"
              description="Create, edit or remove the package cards shown on the homepage."
              collection="packages"
              items={content.packages}
              onAdd={addCatalogRecord}
              onEdit={editCatalogRecord}
              onDelete={deleteCatalogRecord}
            />
            <CatalogManager
              eyebrow="Destination pages"
              title="Regions"
              description="Manage region cards and the region pages linked from the homepage."
              collection="regions"
              items={content.regions}
              onAdd={addCatalogRecord}
              onEdit={editCatalogRecord}
              onDelete={deleteCatalogRecord}
            />
            <CatalogManager
              eyebrow="Seasonal pages"
              title="Seasons"
              description="Manage seasonal cards and the trip pages linked from them."
              collection="seasons"
              items={content.seasons}
              onAdd={addCatalogRecord}
              onEdit={editCatalogRecord}
              onDelete={deleteCatalogRecord}
            />
          </section>
        )}

        {activePage === "site-copy" && <SiteCopyEditor content={content} onChange={mutateContent} />}

        {activePage === "destinations" && (
          <section className="admin-page-content">
            <div className="admin-panel">
              <div className="admin-panel-heading"><div><p className="admin-eyebrow">Domestic packages</p><h2>Manage destinations</h2><p>Add or update destination cards and their trip details.</p></div><button className="admin-primary-button" onClick={() => setEditor({ type: "destination", item: { id: `destination-${Date.now()}`, tags: [], seasons: [], highlights: [], itinerary: [] } })}><Plus size={16} /> Add destination</button></div>
              <div className="admin-filter-row"><label htmlFor="admin-domestic-state">Filter by state</label><select id="admin-domestic-state" value={stateFilter} onChange={(event) => setStateFilter(event.target.value)}><option value="">All states ({content.destinations.length})</option>{states.map((state) => <option key={state.name} value={state.name}>{state.name}</option>)}</select><span>{filteredTrips(content.destinations).length} destinations</span></div>
              <div className="admin-trip-grid">
                {filteredTrips(content.destinations).map((trip) => <article className="admin-trip-card" key={trip.id}><img src={trip.image} alt="" /><div className="admin-trip-card-copy"><span>{trip.state} · {trip.days}</span><h3>{trip.name}</h3><p>{trip.price || "Price on request"}</p><div><button className="admin-secondary-button" onClick={() => setEditor({ type: "destination", item: trip })}><Pencil size={14} /> Edit</button><button className="admin-icon-button admin-delete-button" onClick={() => deleteTrip("domestic", trip)} aria-label={`Delete ${trip.name}`}><Trash2 size={15} /></button></div></div></article>)}
                {!filteredTrips(content.destinations).length && <p className="admin-empty">No domestic destinations for this state yet.</p>}
              </div>
            </div>
          </section>
        )}

        {activePage === "pilgrimages" && (
          <section className="admin-page-content">
            <div className="admin-panel">
              <div className="admin-panel-heading"><div><p className="admin-eyebrow">Spiritual journeys</p><h2>Manage pilgrimages</h2><p>Maintain pilgrimage cards, routes and state-specific temples or monuments.</p></div><button className="admin-primary-button" onClick={() => setEditor({ type: "pilgrimage", item: { id: `pilgrimage-${Date.now()}`, attractions: [], highlights: [], itinerary: [] } })}><Plus size={16} /> Add pilgrimage</button></div>
              <div className="admin-filter-row"><label htmlFor="admin-pilgrimage-state">Filter by state</label><select id="admin-pilgrimage-state" value={stateFilter} onChange={(event) => setStateFilter(event.target.value)}><option value="">All states ({content.pilgrimages.length})</option>{states.map((state) => <option key={state.name} value={state.name}>{state.name}</option>)}</select><span>{filteredTrips(content.pilgrimages).length} pilgrimage packages</span></div>
              <div className="admin-trip-grid">
                {filteredTrips(content.pilgrimages).map((trip) => <article className="admin-trip-card" key={trip.id}><img src={trip.image} alt="" /><div className="admin-trip-card-copy"><span>{trip.state} · {trip.days}</span><h3>{trip.name}</h3><p>{trip.price || "Price on request"}</p><small>{(trip.attractions || []).length} listed temples / monuments</small><div><button className="admin-secondary-button" onClick={() => setEditor({ type: "pilgrimage", item: trip })}><Pencil size={14} /> Edit</button><button className="admin-icon-button admin-delete-button" onClick={() => deleteTrip("pilgrimage", trip)} aria-label={`Delete ${trip.name}`}><Trash2 size={15} /></button></div></div></article>)}
                {!filteredTrips(content.pilgrimages).length && <p className="admin-empty">No pilgrimage packages for this state yet.</p>}
              </div>
            </div>
          </section>
        )}

        {activePage === "leads" && (
          <section className="admin-page-content">
            <div className="admin-panel">
              <div className="admin-panel-heading">
                <div><p className="admin-eyebrow">Customer enquiries</p><h2>Trip enquiries</h2><p>Recent requests submitted from the public website.</p></div>
                <button className="admin-secondary-button" type="button" onClick={() => loadLeads().catch((error) => setPageError(error.message))}>
                  <RefreshCw size={14} /> Refresh
                </button>
              </div>
              {leads.length ? (
                <div className="admin-lead-table-wrap">
                  <table className="admin-lead-table">
                    <thead><tr><th>Received</th><th>Name / contact</th><th>Destination</th><th>Travel plan</th><th>Channel</th><th>Status</th><th>Email notifications</th></tr></thead>
                    <tbody>
                      {leads.map((lead) => (
                        <tr key={lead.id}>
                          <td>{lead.createdAt ? new Date(lead.createdAt).toLocaleString() : "—"}</td>
                          <td><strong>{lead.name}</strong>{lead.phone && <small>{lead.phone}</small>}{Object.entries(lead.customFields || {}).map(([key, value]) => <small key={key}>{key}: {value}</small>)}</td>
                          <td>{lead.destination || "—"}</td>
                          <td>{[lead.travelDate, lead.travelers].filter(Boolean).join(" · ") || "—"}</td>
                          <td>{lead.deliveryMethod}</td>
                          <td>{lead.deliveryStatus || "received"}</td>
                          <td>
                            <div className="admin-email-status">
                              <small>Admin: {emailDeliveryLabel(lead.adminEmailStatus)}</small>
                              <small>Customer: {emailDeliveryLabel(lead.customerEmailStatus)}</small>
                              {["pending", "failed", "not_configured"].includes(lead.adminEmailStatus) ||
                              ["pending", "failed", "not_configured"].includes(lead.customerEmailStatus) ? (
                                <button
                                  className="admin-secondary-button"
                                  type="button"
                                  onClick={() => retryLeadEmail(lead)}
                                  disabled={Boolean(retryingLeadId)}
                                >
                                  <RefreshCw size={13} />
                                  {retryingLeadId === lead.id ? "Retrying…" : "Retry email"}
                                </button>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="admin-empty">No trip enquiries have been submitted yet.</p>
              )}
            </div>
          </section>
        )}

        {activePage === "backups" && (
          <section className="admin-page-content">
            <div className="admin-panel">
              <div className="admin-panel-heading admin-backup-heading">
                <div>
                  <p className="admin-eyebrow">TiDB data protection</p>
                  <h2>Database backups</h2>
                  <p>Back up relational content, trip prices and media, enquiries, request limits, and analytics. Backups are stored privately on the backend host.</p>
                </div>
                <button
                  className="admin-primary-button"
                  type="button"
                  onClick={createBackup}
                  disabled={Boolean(backupAction)}
                >
                  <Database size={15} /> {backupAction === "create" ? "Creating and verifying…" : "Create backup"}
                </button>
              </div>

              <div className="admin-backup-notice">
                <ShieldCheck size={17} />
                <p>Restore replaces the listed TiDB tables. A safety backup is created first, and the backup schema and checksums are checked before any records change. Versions 1 and 2 do not contain media and leave current media tables unchanged; version 3 includes media. Automatic scheduling is off.</p>
              </div>

              {restoreTarget && (
                <form className="admin-backup-restore" onSubmit={restoreBackup}>
                  <div>
                    <strong>Confirm database restore</strong>
                    <p>To restore <code>{restoreTarget.id}</code>, type <code>RESTORE {restoreTarget.id}</code>. Current data will be replaced only after a safety backup succeeds.</p>
                  </div>
                  <TextField
                    label={`Type RESTORE ${restoreTarget.id}`}
                    value={restoreConfirmation}
                    onChange={setRestoreConfirmation}
                    autoComplete="off"
                    spellCheck="false"
                    required
                  />
                  <div className="admin-button-row">
                    <button className="admin-danger-button" type="submit" disabled={Boolean(backupAction) || restoreConfirmation !== `RESTORE ${restoreTarget.id}`}>
                      <RotateCcw size={14} /> {backupAction === `restore:${restoreTarget.id}` ? "Restoring…" : "Restore backup"}
                    </button>
                    <button className="admin-secondary-button" type="button" onClick={() => { setRestoreTarget(null); setRestoreConfirmation(""); }} disabled={Boolean(backupAction)}>
                      Cancel
                    </button>
                  </div>
                </form>
              )}

              <div className="admin-backup-history-heading">
                <div><h3>Backup history</h3><p>Retention keeps up to {backupRetentionCount} files; older files are pruned after a verified backup is created.</p></div>
                <button className="admin-secondary-button" type="button" onClick={() => loadBackups().catch((error) => setPageError(error.message))} disabled={backupLoading || Boolean(backupAction)}>
                  <RefreshCw size={14} /> Refresh
                </button>
              </div>
              {backupLoading ? (
                <p className="admin-empty"><span className="admin-spinner" /> Loading backups…</p>
              ) : backups.length ? (
                <div className="admin-backup-list">
                  {backups.map((backup) => (
                    <article className="admin-backup-item" key={backup.id}>
                      <div className="admin-backup-file-icon"><Database size={18} /></div>
                      <div className="admin-backup-details">
                        <strong>{formatBackupDate(backup.createdAt)}</strong>
                        <code>{backup.id}.json</code>
                        <small>{formatBackupSize(backup.sizeBytes)}</small>
                      </div>
                      <div className="admin-backup-actions">
                        <button className="admin-secondary-button" type="button" onClick={() => downloadBackup(backup)} disabled={Boolean(backupAction)}>
                          <Download size={14} /> {backupAction === `download:${backup.id}` ? "Preparing…" : "Download"}
                        </button>
                        <button className="admin-danger-button" type="button" onClick={() => { setRestoreTarget(backup); setRestoreConfirmation(""); setPageError(""); }} disabled={Boolean(backupAction)}>
                          <RotateCcw size={14} /> Restore
                        </button>
                      </div>
                    </article>
                  ))}
                </div>
              ) : (
                <p className="admin-empty">No database backups found. Create a backup to get started.</p>
              )}
            </div>
          </section>
        )}

        {activePage === "heroes" && (
          <section className="admin-page-content">
            <div className="admin-hero-tab-groups">
              <div className="admin-hero-tab-group">
                <p className="admin-hero-tab-label">Main pages</p>
                <div className="admin-hero-page-tabs">
                  {[["home", "Homepage"], ["domestic", "Domestic"], ["pilgrimage", "Pilgrimage"]].map(([page, label]) => <button type="button" key={page} className={(editor?.page || "home") === page ? "active" : ""} onClick={() => setEditor({ type: "hero-page", page })}>{label}</button>)}
                </div>
              </div>
              <div className="admin-hero-tab-group">
                <p className="admin-hero-tab-label">Region pages</p>
                <div className="admin-hero-page-tabs">
                  {content.regions.map((region) => {
                    const page = `region:${region.id}`;
                    return <button type="button" key={page} className={editor?.page === page ? "active" : ""} onClick={() => setEditor({ type: "hero-page", page })}>{region.name}</button>;
                  })}
                </div>
              </div>
              <div className="admin-hero-tab-group">
                <p className="admin-hero-tab-label">Season pages</p>
                <div className="admin-hero-page-tabs">
                  {content.seasons.map((season) => {
                    const page = `season:${season.id}`;
                    return <button type="button" key={page} className={editor?.page === page ? "active" : ""} onClick={() => setEditor({ type: "hero-page", page })}>{season.name}</button>;
                  })}
                </div>
              </div>
            </div>
            <HeroEditor key={editor?.type === "hero-page" ? editor.page : "home"} page={editor?.type === "hero-page" ? editor.page : "home"} content={content} onUpload={uploadMedia} onChange={mutateContent} />
            <div className="admin-panel admin-hero-other-pages">
              <div className="admin-panel-heading"><div><p className="admin-eyebrow">More page heroes</p><h2>About and Contact</h2><p>About and Contact hero slides can be edited with their page content.</p></div></div>
              <div className="admin-quick-grid"><button onClick={() => setActivePage("about")}><ShieldCheck size={17} /><span>Edit About page</span><ArrowUpRight size={14} /></button><button onClick={() => setActivePage("contact")}><Phone size={17} /><span>Edit Contact page</span><ArrowUpRight size={14} /></button></div>
            </div>
          </section>
        )}

        {activePage === "about" && (
          <section className="admin-page-content">
            <HeroEditor page="about" content={content} onUpload={uploadMedia} onChange={mutateContent} />
            <SiteTextEditor page="about" content={content} onChange={mutateContent} />
          </section>
        )}

        {activePage === "contact" && (
          <section className="admin-page-content">
            <HeroEditor page="contact" content={content} onUpload={uploadMedia} onChange={mutateContent} />
            <SiteTextEditor page="contact" content={content} onChange={mutateContent} />
          </section>
        )}
      </main>

      {editor?.type === "destination" && <DestinationEditor key={editor.item.id} trip={editor.item} states={states} onUpload={uploadMedia} onClose={() => setEditor(null)} onSave={saveDestination} saving={saving} />}
      {editor?.type === "pilgrimage" && <PilgrimageEditor key={editor.item.id} trip={editor.item} states={states} attractions={attractions} onUpload={uploadMedia} onClose={() => setEditor(null)} onSave={savePilgrimage} saving={saving} />}
      {editor?.type === "catalog" && (
        <CatalogRecordEditor
          key={`${editor.collection}:${editor.item.id}`}
          collection={editor.collection}
          item={editor.item}
          onClose={() => setEditor(null)}
          onSave={(value) => saveCatalogRecord(editor.collection, editor.item.id, value)}
          onUpload={uploadMedia}
          saving={saving}
        />
      )}
      {profile && <AdminProfileModal profile={profile} onClose={() => setProfile(null)} />}
    </div>
  );
}

export default AdminPortal;
