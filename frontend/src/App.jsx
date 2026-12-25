import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowRight,
  ArrowUpRight,
  CalendarDays,
  Check,
  ChevronDown,
  Compass,
  Facebook,
  Flower2,
  Heart,
  Instagram,
  Mail,
  MapPin,
  MessageCircle,
  Menu,
  Mountain,
  Plane,
  Search,
  ShieldCheck,
  Snowflake,
  Sun,
  UsersRound,
  UserRound,
  Wind,
  X,
} from "lucide-react";
import {
  applyPriceDiscount,
  formatGroupPrice,
  getDiscountPercent,
  getGroupPriceAmount,
  getTripTypePriceAmount,
} from "./travelPricing.js";
import { createWhatsAppChatUrl } from "./whatsapp.js";
import { applyPageSeo } from "./seo.js";
import { getHeroVideoPlatformLabel, parseHeroVideoUrl } from "../../shared/heroVideo.js";

const AdminLoginModal = lazy(() => import("../../admin/src/AdminLoginModal.jsx")
  .then((module) => ({ default: module.AdminLoginModal })));

let cachedPublicContent = null;
let cachedPublicContentAt = 0;
let publicContentRequest = null;
let volatileVisitorId = "";
let volatileSessionId = "";
const publicContentCacheMs = 10_000;
const defaultLogoUrl = "/images/season-sights-logo.jpeg";
const defaultBranding = {
  wordmark: "SeasonSights",
  wordmarkAccent: "Sights",
  logoUrl: defaultLogoUrl,
  logoAlt: "SeasonSights — Every Season Has a Story",
  headerCta: "Plan Your Trip",
};
const defaultNavigationLabels = {
  home: "Home",
  domestic: "Domestic",
  pilgrimage: "Pilgrimage",
  about: "About",
  contact: "Contact",
};
const initialHomeSlide = {
  alt: "Scenic India landscape",
  eyebrow: "Thoughtful journeys across India",
  title: "Discover India, your way",
  copy: "Explore thoughtfully planned journeys, made for every season.",
};
const initialDomesticHero = {
  eyebrow: "Discover India",
  title: "Explore Domestic Journeys",
  copy: "Find thoughtfully planned escapes across India's landscapes and culture.",
};
const initialPilgrimageHero = {
  eyebrow: "Meaningful journeys",
  title: "Pilgrimage Tours",
  copy: "Explore India's sacred destinations with a thoughtfully planned journey.",
};
const initialHomePresentation = {
  domesticAction: "Explore Domestic Trips",
  pilgrimageHeroAction: "Pilgrimage Journeys",
  packagesEyebrow: "Thoughtfully curated",
  packagesTitle: "Journeys made for every season",
  packagesAction: "Why travel with us?",
  destinationsEyebrow: "Curated Indian escapes",
  destinationsTitle: "Explore India",
  destinationsAction: "Explore domestic trips",
  searchResultsEyebrow: "Trips matching {searchLabel}",
  pilgrimageEyebrow: "Sacred journeys",
  pilgrimageTitle: "Meaningful Pilgrimage Tours",
  pilgrimageCopy: "Thoughtfully planned journeys to India's sacred destinations.",
  pilgrimageAction: "Explore pilgrimage tours",
  regionsEyebrow: "Explore India",
  regionsTitle: "Journeys across every region",
  seasonsEyebrow: "Plan your season",
  seasonsTitle: "Travel at the right time",
  whyTitle: "Travel thoughtfully with SeasonSights",
  contactTitle: "Let's plan your next journey",
  contactCopy: "Tell us what you have in mind and our travel team will help you plan.",
};
const initialDomesticPresentation = {
  listEyebrow: "Curated domestic journeys",
  listTitle: "Explore trips across India",
  searchEyebrow: "Search results for {search}",
  searchTitle: "{count} trips found",
  promoEyebrow: "Looking for a meaningful escape?",
  promoTitle: "Discover a pilgrimage journey",
  promoCopy: "Explore thoughtfully planned visits to India's sacred destinations.",
  promoAction: "Explore pilgrimage",
};
const initialPilgrimagePresentation = {
  listEyebrow: "Meaningful journeys",
  listTitle: "Explore pilgrimage tours",
};

function createAnalyticsId() {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  if (typeof globalThis.crypto?.getRandomValues !== "function") return "";
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function getAnalyticsId(getStorage, key, volatileId) {
  try {
    const storage = getStorage();
    const stored = storage.getItem(key);
    if (stored) return stored;
    const created = createAnalyticsId();
    if (created) storage.setItem(key, created);
    return created;
  } catch {
    if (!volatileId.value) volatileId.value = createAnalyticsId();
    return volatileId.value;
  }
}

function getAnalyticsReferrer() {
  try {
    const referrer = new URL(document.referrer);
    return referrer.origin === window.location.origin ? "" : referrer.origin;
  } catch {
    return "";
  }
}

function trackPageView({ pagePath, pageTitle, destinationType, destinationId }) {
  const visitorId = getAnalyticsId(() => window.localStorage, "seasonsights_analytics_visitor", {
    get value() { return volatileVisitorId; },
    set value(value) { volatileVisitorId = value; },
  });
  const sessionId = getAnalyticsId(() => window.sessionStorage, "seasonsights_analytics_session", {
    get value() { return volatileSessionId; },
    set value(value) { volatileSessionId = value; },
  });
  const eventId = createAnalyticsId();
  if (!visitorId || !sessionId || !eventId) return;

  const screenWidth = window.innerWidth;
  const deviceCategory = screenWidth <= 767
    ? "mobile"
    : screenWidth <= 1023
      ? "tablet"
      : "desktop";
  void fetch(`${API_BASE}/analytics/page-view`, {
    method: "POST",
    credentials: "same-origin",
    keepalive: true,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      eventId,
      visitorId,
      sessionId,
      pagePath,
      pageTitle,
      referrer: getAnalyticsReferrer(),
      deviceCategory,
      destinationType,
      destinationId,
    }),
  }).catch(() => {});
}

async function loadPublicContent(force = false) {
  if (!force && cachedPublicContent && Date.now() - cachedPublicContentAt < publicContentCacheMs) {
    return cachedPublicContent;
  }
  if (publicContentRequest) return publicContentRequest;

  publicContentRequest = fetch(`${API_BASE}/public-content`, { cache: "no-cache" })
    .then(async (response) => {
      if (!response.ok) throw new Error("Could not load public website content.");
      const content = await response.json();
      cachedPublicContent = content;
      cachedPublicContentAt = Date.now();
      return content;
    })
    .finally(() => { publicContentRequest = null; });
  return publicContentRequest;
}

const API_BASE = (import.meta.env.VITE_API_BASE_URL || "/api").replace(/\/+$/, "");
const legacyRegionAliases = {
  northwest: "north",
  northeast: "east",
  central: "west",
  southeast: "south",
  southwest: "south",
};
const months = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const sections = [
  ["home", "/"],
  ["domestic", "/domestic"],
  ["pilgrimage", "/pilgrimage"],
  ["about", "/about"],
  ["contact", "/contact"],
];

function formatCopy(template, values) {
  return String(template || "").replace(/\{([a-zA-Z]+)\}/g, (_match, key) => String(values[key] ?? ""));
}

function BrandWordmark({ branding }) {
  const wordmark = branding.wordmark || "";
  const accent = branding.wordmarkAccent || "";
  const accentIndex = accent ? wordmark.lastIndexOf(accent) : -1;
  const prefix = accentIndex >= 0 ? wordmark.slice(0, accentIndex) : wordmark;
  return (
    <span className="brand-name">
      {prefix}
      {accentIndex >= 0 && <span className="brand-orange">{wordmark.slice(accentIndex)}</span>}
      <Plane className="brand-plane" size={15} />
    </span>
  );
}

function getResponsiveImageSources(src, highResolution = false) {
  try {
    const url = new URL(src, window.location.origin);
    if (url.hostname !== "images.unsplash.com") return undefined;
    const widths = highResolution
      ? [480, 768, 1200, 1800, 2400, 3200, 3840]
      : [480, 768, 1200, 1800];
    return widths
      .map((width) => {
        const candidate = new URL(url);
        candidate.searchParams.set("w", String(width));
        if (highResolution) candidate.searchParams.set("q", "90");
        return `${candidate.href} ${width}w`;
      })
      .join(", ");
  } catch {
    return undefined;
  }
}

function Image({
  src,
  alt,
  className = "",
  onError,
  loading = "lazy",
  sizes = "(max-width: 720px) 100vw, (max-width: 1200px) 50vw, 33vw",
  width = 800,
  height = 600,
  fetchPriority,
  highResolution = false,
  ...props
}) {
  const [failed, setFailed] = useState(false);
  return (
    <img
      className={`${className}${failed ? " image-failed" : ""}`}
      src={failed ? undefined : src}
      srcSet={failed ? undefined : getResponsiveImageSources(src, highResolution)}
      sizes={sizes}
      alt={alt}
      loading={loading}
      width={width}
      height={height}
      fetchpriority={fetchPriority}
      onError={(event) => {
        setFailed(true);
        onError?.(event);
      }}
      {...props}
    />
  );
}

function SectionHeading({ eyebrow, title, action, onAction }) {
  return (
    <div className="section-heading">
      <div>
        <p className="eyebrow">{eyebrow}</p>
        <h2>{title}</h2>
      </div>
      {action && (
        <button className="text-link" onClick={onAction}>
          {action} <ArrowRight size={15} />
        </button>
      )}
    </div>
  );
}

function DropdownField({
  title,
  icon: Icon,
  value,
  options,
  placeholder,
  onChange,
  searchable = false,
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const wrapperRef = useRef(null);
  const inputRef = useRef(null);
  const listId = useId();
  const visibleOptions = options.filter((option) =>
    option.label.toLowerCase().includes(query.trim().toLowerCase()),
  );

  useEffect(() => {
    if (!open) return undefined;
    const closeOnOutsideClick = (event) => {
      if (!wrapperRef.current?.contains(event.target)) setOpen(false);
    };
    const closeOnEscape = (event) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  const chooseOption = (option) => {
    onChange(option.value);
    setQuery("");
    setOpen(false);
  };

  const handleSearchKeyDown = (event) => {
    if (event.key === "ArrowDown" && visibleOptions.length) {
      event.preventDefault();
      wrapperRef.current?.querySelector('[role="option"]')?.focus();
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (visibleOptions.length) chooseOption(visibleOptions[0]);
      else if (query.trim()) chooseOption({ value: query.trim() });
    }
  };

  return (
    <div
      className={`search-field dropdown-field${open ? " dropdown-open" : ""}`}
      ref={wrapperRef}
    >
      <Icon size={20} aria-hidden="true" />
      <span className="field-copy">
        <span className="field-title">{title}</span>
        {searchable ? (
          <input
            ref={inputRef}
            className="search-input"
            role="combobox"
            aria-label={title}
            aria-expanded={open}
            aria-controls={listId}
            aria-autocomplete="list"
            autoComplete="off"
            placeholder={placeholder}
            value={open ? query : value}
            onFocus={() => {
              setQuery(value);
              setOpen(true);
            }}
            onChange={(event) => {
              setQuery(event.target.value);
              onChange(event.target.value);
              setOpen(true);
            }}
            onKeyDown={handleSearchKeyDown}
          />
        ) : (
          <button
            type="button"
            className={`dropdown-trigger${value ? " has-value" : ""}`}
            aria-label={`${title}: ${value || placeholder}`}
            aria-haspopup="listbox"
            aria-expanded={open}
            aria-controls={listId}
            onClick={() => {
              setQuery("");
              setOpen((current) => !current);
            }}
          >
            {value || placeholder}
          </button>
        )}
      </span>
      <ChevronDown className="field-chevron" size={15} aria-hidden="true" />
      {open && (
        <div className="dropdown-menu" id={listId} role="listbox" aria-label={title}>
          {searchable && (
            <p className="dropdown-hint">
              {query ? `${visibleOptions.length} matching options` : "Type to find a destination"}
            </p>
          )}
          {visibleOptions.length ? (
            visibleOptions.map((option) => (
              <button
                type="button"
                role="option"
                aria-selected={value === option.value}
                className={`dropdown-option${value === option.value ? " option-selected" : ""}`}
                key={option.value || "any"}
                onClick={() => chooseOption(option)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    chooseOption(option);
                  }
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    event.currentTarget.nextElementSibling?.focus();
                  }
                  if (event.key === "ArrowUp") {
                    event.preventDefault();
                    const previous = event.currentTarget.previousElementSibling;
                    if (previous?.getAttribute("role") === "option") previous.focus();
                    else inputRef.current?.focus();
                  }
                }}
              >
                <span>{option.label}</span>
                {value === option.value && <Check size={15} />}
              </button>
            ))
          ) : (
            <p className="dropdown-empty">No matches. Press Enter to search for “{query}”.</p>
          )}
        </div>
      )}
    </div>
  );
}

function PriceComparison({ amount, discountPercent, discountedAmount, className }) {
  const finalAmount = discountedAmount === undefined
    ? applyPriceDiscount(amount, discountPercent)
    : discountedAmount;
  const showDiscount = amount !== null && discountPercent > 0;
  return (
    <span className={className}>
      {showDiscount && <del>{formatGroupPrice(amount)}</del>}
      <strong>{formatGroupPrice(finalAmount)}</strong>
      {showDiscount && <em className="price-discount-badge">{discountPercent}% OFF</em>}
    </span>
  );
}

function TourModal({ tour, onClose, onPlanTrip }) {
  const [activeImage, setActiveImage] = useState(0);
  const [travelerChoice, setTravelerChoice] = useState("1");
  const [manualHeadcount, setManualHeadcount] = useState("");
  const travelerSelectId = useId();
  const headcountInputId = useId();
  const images = tour.gallery?.length ? tour.gallery : [tour.image];
  const highlights = tour.highlights || tour.tags || [];
  const itinerary = tour.itinerary || [];
  const imageCredits = tour.imageCredits || (tour.imageCredit ? [tour.imageCredit] : []);
  const selectedTripType = ["office", "family", "bachelor"].includes(travelerChoice);
  const tripTypeLabel = {
    office: "Office trip",
    family: "Family trip",
    bachelor: "Bachelor trip",
  }[travelerChoice];
  const perPersonTripTypePrice = selectedTripType ? getTripTypePriceAmount(tour, travelerChoice) : null;
  const parsedHeadcount = Number(manualHeadcount);
  const validHeadcount = Number.isSafeInteger(parsedHeadcount) && parsedHeadcount > 0
    ? parsedHeadcount
    : null;
  const calculatedTripTotal = perPersonTripTypePrice !== null && validHeadcount !== null
    ? perPersonTripTypePrice * validHeadcount
    : null;
  const selectedPriceDiscount = getDiscountPercent(
    tour,
    selectedTripType ? "tripType" : "group",
    travelerChoice,
  );
  const selectedGroupPrice = selectedTripType
    ? Number.isSafeInteger(calculatedTripTotal) && calculatedTripTotal > 0
      ? calculatedTripTotal
      : null
    : getGroupPriceAmount(tour, travelerChoice);
  const discountedTripTypePerPersonPrice = applyPriceDiscount(perPersonTripTypePrice, selectedPriceDiscount);
  const discountedTripTypeTotal = discountedTripTypePerPersonPrice !== null && validHeadcount !== null
    ? discountedTripTypePerPersonPrice * validHeadcount
    : null;
  const discountedGroupPrice = selectedTripType
    ? Number.isSafeInteger(discountedTripTypeTotal) && discountedTripTypeTotal >= 0
      ? discountedTripTypeTotal
      : null
    : applyPriceDiscount(selectedGroupPrice, selectedPriceDiscount);
  const selectedPerPersonPrice = selectedTripType
    ? perPersonTripTypePrice
    : selectedGroupPrice === null
      ? null
      : selectedGroupPrice / Number(travelerChoice);
  const discountedPerPersonPrice = selectedTripType
    ? discountedTripTypePerPersonPrice
    : discountedGroupPrice === null
      ? null
      : discountedGroupPrice / Number(travelerChoice);
  const hasSelectedDiscount = selectedPriceDiscount > 0 && selectedPerPersonPrice !== null;
  const travelerLabel = selectedTripType
    ? `${tripTypeLabel}${validHeadcount ? ` · ${validHeadcount} people` : ""}`
    : `${travelerChoice} ${travelerChoice === "1" ? "person" : "people"}`;
  const leadTravelerDescription = selectedTripType
    ? travelerLabel
    : `${travelerChoice} ${travelerChoice === "1" ? "person" : "people"}`;

  useEffect(() => {
    const closeOnEscape = (event) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  return (
    <div
      className="tour-modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="tour-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tour-modal-title"
      >
        <button className="tour-modal-close" onClick={onClose} aria-label="Close tour details">
          <X size={20} />
        </button>
        <div className="tour-modal-layout">
          <div className="tour-gallery">
            <Image className="tour-main-image" src={images[activeImage]} alt={tour.name || tour.title} />
            {images.length > 1 && (
              <div className="tour-thumbnails" aria-label="Tour photos">
                {images.map((image, index) => (
                  <button
                    className={index === activeImage ? "tour-thumbnail thumbnail-active" : "tour-thumbnail"}
                    key={image}
                    onClick={() => setActiveImage(index)}
                    aria-label={`Show tour photo ${index + 1}`}
                    aria-pressed={index === activeImage}
                  >
                    <Image src={image} alt={`${tour.name || tour.title} photo ${index + 1}`} />
                  </button>
                ))}
              </div>
            )}
            {imageCredits.length > 0 && (
              <div className="tour-photo-credits" aria-label="Photo credits">
                {imageCredits.map((credit, index) => (
                  <a
                    className="tour-photo-credit"
                    href={credit.url}
                    target="_blank"
                    rel="noreferrer"
                    key={credit.url}
                  >
                    {imageCredits.length > 1 ? `${index + 1}. ` : "Photo credit: "}
                    {credit.label}
                  </a>
                ))}
              </div>
            )}
          </div>
          <div className="tour-details">
            <div className="tour-details-heading">
              <p className="eyebrow">{tour.kind === "pilgrimage" ? "Sacred journey" : tour.region || "Handpicked holiday"}</p>
              <h2 id="tour-modal-title">{tour.name || tour.title}</h2>
            </div>
            {tour.route && <p className="tour-route">{tour.route}</p>}
            <p className="tour-overview">{tour.overview || tour.description}</p>
            <div className="tour-facts">
              {tour.days && <span className="tour-duration"><CalendarDays size={15} /> {tour.days}</span>}
              {(tour.groupPrices || tour.price) && (
                <div className="tour-price-estimator">
                  <div className="tour-price-estimator-top">
                    <div className="tour-price-per-person">
                        <span>
                          {selectedTripType
                            ? "Price per person"
                            : travelerChoice === "1"
                              ? "1 person total"
                              : `Per person · ${travelerChoice} people`}
                        </span>
                        <PriceComparison
                          className="tour-price-current"
                          amount={selectedPerPersonPrice}
                          discountPercent={hasSelectedDiscount ? selectedPriceDiscount : 0}
                          discountedAmount={discountedPerPersonPrice}
                        />
                    </div>
                    <label className="tour-traveler-control" htmlFor={travelerSelectId}>
                      <UsersRound size={16} aria-hidden="true" />
                        <span>Group size / trip type</span>
                      <select
                        id={travelerSelectId}
                        value={travelerChoice}
                        onChange={(event) => setTravelerChoice(event.target.value)}
                      >
                        <option value="1">Per person</option>
                        <option value="2">2 people</option>
                        <option value="3">3 people</option>
                        <option value="4">4 people</option>
                        <option value="5">5 people</option>
                        <option value="office">Office trip</option>
                        <option value="family">Family trip</option>
                        <option value="bachelor">Bachelor trip</option>
                      </select>
                    </label>
                  </div>
                  {selectedTripType && (
                    <div className="tour-manual-group">
                      <label htmlFor={headcountInputId}>Number of people for {tripTypeLabel.toLowerCase()}</label>
                      <input
                        id={headcountInputId}
                        type="number"
                        min="1"
                        step="1"
                        inputMode="numeric"
                        value={manualHeadcount}
                        onChange={(event) => setManualHeadcount(event.target.value)}
                        placeholder="Enter person count"
                      />
                    </div>
                  )}
                  <div className="tour-price-estimate">
                    <span>Package total · {travelerLabel}</span>
                    <PriceComparison
                      className="tour-price-estimate-values"
                      amount={selectedGroupPrice}
                      discountPercent={hasSelectedDiscount && selectedGroupPrice !== null ? selectedPriceDiscount : 0}
                      discountedAmount={discountedGroupPrice}
                    />
                  </div>
                  <p className="tour-price-note">
                    {selectedTripType
                      ? perPersonTripTypePrice === null
                        ? `The Admin per-person rate for ${tripTypeLabel.toLowerCase()} has not been added yet. Please ask us for a quote.`
                        : validHeadcount === null
                          ? "Enter a whole number of people (at least 1) to calculate the total."
                          : selectedGroupPrice === null
                            ? "The calculated total is outside the supported price range. Please ask us for a quote."
                            : `Calculated as ${formatGroupPrice(perPersonTripTypePrice)} per person × ${validHeadcount} people.`
                      : selectedGroupPrice === null
                        ? "This group price has not been added yet. Please ask us for a quote."
                        : travelerChoice === "1"
                          ? "Total price for the selected group."
                          : `Per-person price is the group total divided by ${travelerChoice}.`}
                  </p>
                </div>
              )}
            </div>
            {highlights.length > 0 && (
              <div className="tour-highlights">
                <h3>Trip highlights</h3>
                <ul>
                  {highlights.map((highlight) => <li key={highlight}><Check size={14} /> {highlight}</li>)}
                </ul>
              </div>
            )}
            {itinerary.length > 0 && (
              <div className="tour-itinerary">
                <h3>{tour.kind === "pilgrimage" ? "Journey at a glance" : "Suggested itinerary"}</h3>
                <ol>
                  {itinerary.map((stop, index) => (
                    <li key={`${stop}-${index}`}>
                      <span>{String(index + 1).padStart(2, "0")}</span>
                      <p>{stop}</p>
                    </li>
                  ))}
                </ol>
              </div>
            )}
            <button
              className="button button-orange tour-plan-button"
              onClick={() => onPlanTrip(tour.name || tour.title, leadTravelerDescription)}
            >
              <Plane size={16} /> Plan this trip <ArrowRight size={15} />
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}

const heroSlideDuration = 10_000;

function buildHeroSlideQueue(slides) {
  const images = slides.filter((slide) => slide.mediaType !== "video");
  const videos = slides.filter((slide) => slide.mediaType === "video");
  if (!videos.length) return slides;

  const queue = [];
  let imageIndex = 0;
  let videoIndex = 0;
  while (imageIndex < images.length || videoIndex < videos.length) {
    const nextImages = images.slice(imageIndex, imageIndex + 2);
    queue.push(...nextImages);
    imageIndex += nextImages.length;
    if (videoIndex < videos.length) queue.push(videos[videoIndex++]);
  }
  return queue;
}

function HeroMedia({
  src,
  alt,
  mediaType = "image",
  videoLoop = false,
  className,
  style,
  onEnded,
  onError,
  priority = false,
}) {
  if (!src) {
    return <div className={`${className} hero-media-placeholder`} aria-hidden="true" />;
  }
  if (mediaType === "video") {
    const video = parseHeroVideoUrl(src, { loop: videoLoop });
    if (!video.valid) {
      return <div className={`${className} hero-media-invalid`} role="alert">{video.error}</div>;
    }
    if (video.isEmbed) {
      return (
        <>
          <iframe
            className={`${className} hero-external-embed`}
            src={video.embedUrl}
            title={alt || `${video.platformLabel} video`}
            style={style}
            allow="autoplay; encrypted-media; picture-in-picture; fullscreen; web-share"
            allowFullScreen
            loading="eager"
            referrerPolicy="strict-origin-when-cross-origin"
            onError={onError}
          />
          <a
            className="hero-platform-fallback"
            href={video.sourceUrl}
            target="_blank"
            rel="noreferrer"
          >
            Player blocked? Open on {getHeroVideoPlatformLabel(video.platform)}
          </a>
        </>
      );
    }
    return (
      <video
        className={className}
        src={video.sourceUrl}
        aria-label={alt}
        style={style}
        autoPlay
        loop={videoLoop}
        muted
        playsInline
        preload="metadata"
        onEnded={onEnded}
        onError={onError}
      />
    );
  }
  return (
    <Image
      className={className}
      src={src}
      alt={alt}
      style={style}
      onError={onError}
      loading={priority ? "eager" : "lazy"}
      fetchPriority={priority ? "high" : undefined}
      highResolution
      width={1920}
      height={1080}
      sizes="100vw"
    />
  );
}

function PageHero({ slides, image, alt, eyebrow, title, copy, imagePosition, mediaType, videoLoop, variant }) {
  const pageSlides = buildHeroSlideQueue(slides?.length
    ? slides
    : [{ src: image, alt, eyebrow, title, copy, imagePosition, mediaType, videoLoop }]);
  const [slideIndex, setSlideIndex] = useState(0);
  const activeSlide = pageSlides[slideIndex] || pageSlides[0];
  const heroImagePosition = variant === "pilgrimage" &&
    (!activeSlide.imagePosition || activeSlide.imagePosition === "65%")
    ? "38%"
    : activeSlide.imagePosition;

  useEffect(() => {
    setSlideIndex((index) => Math.min(index, pageSlides.length - 1));
  }, [pageSlides.length]);

  useEffect(() => {
    if (pageSlides.length < 2 || activeSlide.mediaType === "video") return undefined;
    const timer = window.setTimeout(() => {
      setSlideIndex((index) => (index + 1) % pageSlides.length);
    }, heroSlideDuration);
    return () => window.clearTimeout(timer);
  }, [pageSlides.length, slideIndex, activeSlide.id, activeSlide.src, activeSlide.mediaType]);

  const advanceSlide = () => setSlideIndex((index) => (index + 1) % pageSlides.length);
  return (
    <section className={`interior-hero${variant ? ` interior-hero-${variant}` : ""}`}>
      <HeroMedia
        key={activeSlide.id || slideIndex}
        className="interior-hero-image"
        src={activeSlide.src}
        alt={activeSlide.alt}
        mediaType={activeSlide.mediaType}
        videoLoop={activeSlide.videoLoop === true}
        priority
        style={heroImagePosition ? { objectPosition: `center ${heroImagePosition}` } : undefined}
        onEnded={advanceSlide}
        onError={advanceSlide}
      />
      <div className="interior-hero-shade" />
      <div className="page-width interior-hero-content">
        <p className="hero-eyebrow">{activeSlide.eyebrow}</p>
        <h1>{activeSlide.title}</h1>
        <p>{activeSlide.copy}</p>
        {pageSlides.length > 1 && (
          <div className="hero-slide-indicators interior-hero-slide-indicators" aria-label="Page hero slides">
            {pageSlides.map((slide, index) => (
              <button
                type="button"
                key={slide.id || index}
                className={index === slideIndex ? "active" : ""}
                aria-label={`Show slide ${index + 1}`}
                aria-current={index === slideIndex ? "true" : undefined}
                onClick={() => setSlideIndex(index)}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function HeaderSearch({ destinations, onClose, onSearch }) {
  const [query, setQuery] = useState("");
  const searchRef = useRef(null);
  const matches = destinations.filter((place) =>
    `${place.name} ${place.state || ""} ${place.region}`
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const suggestions = query.trim() ? matches : destinations.slice(0, 4);

  useEffect(() => {
    const closeOnOutsideClick = (event) => {
      if (
        !searchRef.current?.contains(event.target) &&
        !event.target.closest(".icon-search")
      ) {
        onClose();
      }
    };
    const closeOnEscape = (event) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [onClose]);

  return (
    <section id="header-search-dropdown" className="header-search-dropdown" ref={searchRef} role="search">
      <form
        className="header-search-form"
        onSubmit={(event) => {
          event.preventDefault();
          onSearch(query.trim());
        }}
      >
        <MapPin size={19} />
        <input
          autoFocus
          aria-label="Search destinations"
          placeholder="Where do you want to go?"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <button className="button button-orange" type="submit" disabled={!query.trim()}>
          <Search size={15} /> Search
        </button>
        <button className="header-search-close" type="button" onClick={onClose} aria-label="Close search">
          <X size={18} />
        </button>
      </form>
      <div className="header-search-suggestions">
        <span>{query.trim() ? "Matching destinations" : "Popular destinations"}</span>
        {suggestions.length ? (
          suggestions.map((place) => (
            <button key={place.id} onClick={() => onSearch(place.name)}>
              <span className="suggestion-place">
                <MapPin size={14} />
                <span className="suggestion-place-copy">
                  <strong>{place.name}</strong>
                  <small>{[place.state, place.region].filter(Boolean).join(" · ")}</small>
                </span>
              </span>
              <ArrowRight size={14} />
            </button>
          ))
        ) : (
          <p>No matching destinations. Try a region such as North India.</p>
        )}
      </div>
    </section>
  );
}

function DestinationGrid({ places, onOpenTrip }) {
  return (
    <div className="destination-grid">
      {places.map((place) => (
        <article className="destination-card" key={place.id}>
          <button
            className="destination-image"
            onClick={() => onOpenTrip(place, "destination")}
            aria-label={`View ${place.name} trip details`}
          >
            <Image src={place.image} alt={`${place.name} holiday destination`} />
            <span className="image-location">
              <MapPin size={13} />
              <span>
                <strong>{place.state || place.region}</strong>
                {place.state && <small>{place.region}</small>}
              </span>
            </span>
            {place.days && (
              <span className="image-duration">
                <CalendarDays size={12} /> {place.days}
              </span>
            )}
          </button>
          <div className="destination-info">
            <div className="destination-title">
              <button
                className="destination-name"
                onClick={() => onOpenTrip(place, "destination")}
              >
                {place.name}
              </button>
              <div className="destination-price">
                <span>From</span>
                <PriceComparison
                  className="destination-price-values"
                  amount={getGroupPriceAmount(place, "1")}
                  discountPercent={getDiscountPercent(place, "group", "1")}
                />
                <small>1 person total</small>
              </div>
            </div>
            <div className="destination-meta">
              {(place.tags?.length ? place.tags : ["Hotel", "Transfers", "Sightseeing"])
                .slice(0, 3)
                .map((tag) => (
                  <span key={tag}><Check size={12} /> {tag}</span>
                ))}
            </div>
            <button
              className="card-arrow"
              aria-label={`View ${place.name} trip details`}
              onClick={() => onOpenTrip(place, "destination")}
            >
              <span>View trip details</span>
              <ArrowUpRight size={16} />
            </button>
          </div>
        </article>
      ))}
    </div>
  );
}

function StateFilter({ id, states, trips, selectedState, onChange, loading }) {
  const visibleCount = trips.filter((trip) => !selectedState || trip.state === selectedState).length;
  return (
    <div className="region-filter-bar">
      <label htmlFor={id}>Filter by state</label>
      <select id={id} value={selectedState} onChange={(event) => onChange(event.target.value)}>
        <option value="">{loading ? "Loading trips…" : `All states (${trips.length})`}</option>
        {states.map((state) => (
          <option value={state} key={state}>
            {state} ({trips.filter((trip) => trip.state === state).length})
          </option>
        ))}
      </select>
      <span aria-live="polite">
        {loading ? "Loading trips…" : `${visibleCount} ${visibleCount === 1 ? "trip" : "trips"}`}
      </span>
    </div>
  );
}

function CollectionLoading({ label }) {
  return (
    <p className="collection-loading" role="status" aria-live="polite">
      <span className="collection-loading-indicator" aria-hidden="true" />
      Loading {label}…
    </p>
  );
}

function CollectionEmpty({ message }) {
  return <p className="empty-results">{message}</p>;
}

function PilgrimageGrid({ trips, onOpenTrip }) {
  return (
    <div className="pilgrimage-cards">
      {trips.map((trip) => (
        <button
          className="pilgrimage-card"
          key={trip.id}
          onClick={() => onOpenTrip(trip, "pilgrimage")}
        >
          <Image src={trip.image} alt={trip.name} />
          <span className="pilgrimage-card-copy">
            <strong>{trip.name}</strong>
            <small>{trip.route}</small>
            <span className="pilgrimage-card-meta">
              {trip.days}
              <span className="pilgrimage-card-pricing">
                <span>From</span>
                <PriceComparison
                  className="pilgrimage-card-price"
                  amount={getGroupPriceAmount(trip, "1")}
                  discountPercent={getDiscountPercent(trip, "group", "1")}
                />
              </span>
            </span>
            <span className="pilgrimage-card-link">View itinerary <ArrowRight size={13} /></span>
          </span>
        </button>
      ))}
    </div>
  );
}

function getLeadFieldValue(lead, fieldId) {
  const builtInFields = ["name", "phone", "destination", "travelDate", "travelers", "deliveryMethod"];
  return builtInFields.includes(fieldId)
    ? lead[fieldId] || ""
    : lead.customFields?.[fieldId] || "";
}

function LeadForm({ fields, lead, setLead, leadState, onReview, id }) {
  const visibleFields = fields.filter((field) => field.visible !== false && !["email", "message"].includes(field.id));
  return (
    <form id={id} className="lead-form" onSubmit={onReview}>
      {visibleFields.map((field) => {
        const value = getLeadFieldValue(lead, field.id);
        const update = (nextValue) => setLead((current) => {
          if (["name", "phone", "destination", "travelDate", "travelers", "deliveryMethod"].includes(field.id)) {
            return { ...current, [field.id]: nextValue };
          }
          return {
            ...current,
            customFields: { ...current.customFields, [field.id]: nextValue },
          };
        });
        const options = field.id === "deliveryMethod"
          ? [{ label: "WhatsApp", value: "whatsapp" }, { label: "Email", value: "email" }]
          : (field.options || []).map((option) => ({ label: option, value: option }));
        const selectOptions = field.id === "travelers" && value && !options.some((option) => option.value === value)
          ? [{ label: value, value }, ...options]
          : options;
        const fieldClass = field.id === "travelers"
          ? "lead-travelers"
          : field.id === "deliveryMethod"
            ? "lead-contact-channel"
            : "";
        return (
          <label className={fieldClass} key={field.id}>
            {field.id === "name" || field.id === "travelers"
              ? <UsersRound size={15} />
              : field.id === "phone"
                ? <span className="phone-prefix">☎</span>
                : field.id === "destination"
                  ? <MapPin size={15} />
                  : field.id === "travelDate"
                    ? <CalendarDays size={15} />
                    : field.id === "deliveryMethod"
                      ? <span>Sent this query on</span>
                      : <UsersRound size={15} />}
            {field.type === "select" ? (
              <select
                aria-label={field.label}
                value={value}
                onChange={(event) => update(event.target.value)}
                required={field.required === true}
              >
                <option value="">Select {field.label.toLowerCase()}</option>
                {selectOptions.map((option) => (
                  <option value={option.value} key={option.value}>{option.label}</option>
                ))}
              </select>
            ) : (
              <input
                aria-label={field.label}
                placeholder={field.label}
                type={field.type === "date" ? "date" : field.id === "phone" ? "tel" : "text"}
                value={value}
                onChange={(event) => update(event.target.value)}
                required={field.required === true}
              />
            )}
          </label>
        );
      })}
      <label className="lead-email-field">
        <Mail size={15} />
        <input
          aria-label="Email address (optional)"
          placeholder="Email address (optional)"
          type="email"
          maxLength={254}
          autoComplete="email"
          value={lead.customFields?.email || ""}
          onChange={(event) => setLead((current) => ({
            ...current,
            customFields: { ...current.customFields, email: event.target.value },
          }))}
        />
      </label>
      <label className="lead-message-field">
        <MessageCircle size={15} />
        <input
          aria-label="Message (optional)"
          placeholder="Message (optional)"
          type="text"
          maxLength={500}
          value={lead.customFields?.message || ""}
          onChange={(event) => setLead((current) => ({
            ...current,
            customFields: { ...current.customFields, message: event.target.value },
          }))}
        />
      </label>
      <button className="button button-orange lead-submit" disabled={leadState.status === "sending"}>
        <Plane size={15} /> Review & Plan My Trip <ArrowRight size={14} />
      </button>
      {leadState.message && (
        <p className={`form-message ${leadState.status}`} role="status">{leadState.message}</p>
      )}
    </form>
  );
}

function LeadConfirmationModal({ fields, lead, leadState, onClose, onConfirm }) {
  const visibleFields = fields.filter((field) => field.visible !== false && !["email", "message"].includes(field.id));
  const answers = visibleFields.map((field) => {
    let value = getLeadFieldValue(lead, field.id);
    if (field.id === "deliveryMethod") value = value === "email" ? "Email" : "WhatsApp";
    return { label: field.label, value: value || "Not provided" };
  });
  answers.push({ label: "Email address", value: lead.customFields?.email || "Not provided" });
  if (lead.customFields?.message) answers.push({ label: "Message", value: lead.customFields.message });

  useEffect(() => {
    const closeOnEscape = (event) => {
      if (event.key === "Escape" && leadState.status !== "sending") onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [leadState.status, onClose]);

  return (
    <div
      className="lead-confirmation-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && leadState.status !== "sending") onClose();
      }}
    >
      <section className="lead-confirmation-modal" role="dialog" aria-modal="true" aria-labelledby="lead-confirmation-title">
        <button className="tour-modal-close" onClick={onClose} aria-label="Close enquiry confirmation" disabled={leadState.status === "sending"}>
          <X size={20} />
        </button>
        <p className="eyebrow">One last check</p>
        <h2 id="lead-confirmation-title">Review your trip request</h2>
        <p className="lead-confirmation-copy">Check your details. Send message will open a pre-filled draft in your selected app; press Send there to deliver it.</p>
        <dl className="lead-confirmation-summary">
          {answers.map((answer) => (
            <div key={answer.label}>
              <dt>{answer.label}</dt>
              <dd>{answer.value}</dd>
            </div>
          ))}
        </dl>
        {leadState.status === "error" && <p className="form-message error" role="alert">{leadState.message}</p>}
        <div className="lead-confirmation-actions">
          <button className="button button-outline" onClick={onClose} disabled={leadState.status === "sending"}>Edit details</button>
          <button className="button button-orange" onClick={onConfirm} disabled={leadState.status === "sending"}>
            <Plane size={15} /> {leadState.status === "sending" ? "Opening…" : "Send message"}
          </button>
        </div>
      </section>
    </div>
  );
}

function WhyChooseGrid({ items = [] }) {
  const icons = {
    compass: Compass,
    mountain: Mountain,
    shield: ShieldCheck,
    heart: Heart,
    sun: Sun,
    flower: Flower2,
  };
  return (
    <div className="why-grid">
      {items.map((item, index) => {
        const Icon = icons[item.icon] || Compass;
        return (
          <div className="why-item" key={`${item.title}-${index}`}>
            <span><Icon size={21} /></span>
            <div><strong>{item.title}</strong><small>{item.description}</small></div>
          </div>
        );
      })}
    </div>
  );
}

function App() {
  const currentPath = window.location.pathname.replace(/\/+$/, "") || "/";
  const requestedRegionId = currentPath.match(/^\/regions\/([^/]+)$/)?.[1];
  const regionId = legacyRegionAliases[requestedRegionId] || requestedRegionId;
  const seasonId = currentPath.match(/^\/seasons\/([^/]+)$/)?.[1];
  const [data, setData] = useState({
    packages: [],
    destinations: [],
    pilgrimages: [],
    regions: [],
    seasons: [],
    states: [],
    attractions: {},
    siteContent: null,
  });
  const [loadError, setLoadError] = useState("");
  const isContentLoading = !data.siteContent && !loadError;
  const [destination, setDestination] = useState("");
  const [month, setMonth] = useState("");
  const [travelers, setTravelers] = useState("2 Adults");
  const [searchLabel, setSearchLabel] = useState("");
  const [searchFilter, setSearchFilter] = useState(null);
  const [selectedTour, setSelectedTour] = useState(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [adminLoginOpen, setAdminLoginOpen] = useState(false);
  const [homeSlideIndex, setHomeSlideIndex] = useState(0);
  const [selectedState, setSelectedState] = useState(
    new URLSearchParams(window.location.search).get("state") || "",
  );
  const [domesticState, setDomesticState] = useState("");
  const [pilgrimageState, setPilgrimageState] = useState("");
  const [pilgrimageAttraction, setPilgrimageAttraction] = useState("");
  const routeSearch = new URLSearchParams(window.location.search).get("search") || "";
  const [lead, setLead] = useState({
    name: "",
    phone: "",
    destination: new URLSearchParams(window.location.search).get("destination") || "",
    travelDate: "",
    travelers: new URLSearchParams(window.location.search).get("travelers") || "2 Adults",
    deliveryMethod: "whatsapp",
    customFields: {},
  });
  const [leadState, setLeadState] = useState({ status: "idle", message: "" });
  const [confirmationOpen, setConfirmationOpen] = useState(false);
  const trackedPageViews = useRef(new Set());

  useEffect(() => {
    if (currentPath === "/admin") return undefined;
    let active = true;
    let loading = false;
    let refreshQueued = false;
    let lastFetchedAt = 0;
    const refreshData = async (force = false) => {
      if (!force && Date.now() - lastFetchedAt < publicContentCacheMs) return;
      if (loading) {
        refreshQueued = refreshQueued || force;
        return;
      }
      loading = true;
      try {
        const latestData = await loadPublicContent(force);
        if (!active) return;
        setData(latestData);
        lastFetchedAt = Date.now();
        setLoadError("");
        setSelectedTour((current) => {
          if (!current) return current;
          const trips = current.kind === "pilgrimage" ? latestData.pilgrimages : latestData.destinations;
          const latestTrip = trips.find((trip) => trip.id === current.id);
          return latestTrip ? { ...latestTrip, kind: current.kind } : current;
        });
      } catch (error) {
        if (active) setLoadError(error.message);
      } finally {
        loading = false;
        if (active && refreshQueued) {
          refreshQueued = false;
          refreshData(true);
        }
      }
    };
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") refreshData();
    };
    refreshData();
    window.addEventListener("focus", refreshData);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    const channel = typeof BroadcastChannel === "function"
      ? new BroadcastChannel("seasonsights-content")
      : null;
    const refreshOnContentUpdate = (event) => {
      if (event.data?.type === "content-updated") refreshData(true);
    };
    channel?.addEventListener("message", refreshOnContentUpdate);
    return () => {
      active = false;
      window.removeEventListener("focus", refreshData);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      channel?.removeEventListener("message", refreshOnContentUpdate);
      channel?.close();
    };
  }, []);

  useEffect(() => {
    const slides = buildHeroSlideQueue(data.siteContent?.home?.slides || []);
    const activeSlide = slides[homeSlideIndex] || slides[0];
    if (currentPath !== "/" || slides.length < 2 || activeSlide?.mediaType === "video") return undefined;
    const timer = window.setTimeout(() => {
      setHomeSlideIndex((index) => (index + 1) % slides.length);
    }, heroSlideDuration);
    return () => window.clearTimeout(timer);
  }, [currentPath, data.siteContent?.home?.slides, homeSlideIndex]);

  useEffect(() => {
    if (currentPath === "/contact" && window.location.hash === "#trip-plan") {
      requestAnimationFrame(() => {
        document.getElementById("trip-plan")?.scrollIntoView({ behavior: "smooth", block: "center" });
      });
    }
  }, [currentPath]);

  useEffect(() => {
    applyPageSeo(data, window.location);
  }, [
    data,
    currentPath,
    window.location.search,
  ]);

  useEffect(() => {
    if (currentPath === "/admin" || (!data.siteContent && !loadError)) return;
    const tripId = new URLSearchParams(window.location.search).get("trip") || "";
    const destination = tripId
      ? data.destinations.find((trip) => String(trip.id) === tripId)
      : null;
    const pilgrimage = tripId
      ? data.pilgrimages.find((trip) => String(trip.id) === tripId)
      : null;
    const destinationType = destination ? "destination" : pilgrimage ? "pilgrimage" : null;
    const destinationId = destination?.id || pilgrimage?.id || null;
    const pageViewKey = `${currentPath}:${destinationType || ""}:${destinationId || ""}`;
    if (trackedPageViews.current.has(pageViewKey)) return;
    trackedPageViews.current.add(pageViewKey);
    trackPageView({
      pagePath: currentPath,
      pageTitle: document.title,
      destinationType,
      destinationId: destinationId ? String(destinationId) : null,
    });
  }, [currentPath, data.siteContent, data.destinations, data.pilgrimages, loadError, window.location.search]);

  useEffect(() => {
    const tripId = new URLSearchParams(window.location.search).get("trip");
    if (!tripId) return;
    const kind = currentPath === "/pilgrimage" ? "pilgrimage" : "domestic";
    const trips = kind === "pilgrimage" ? data.pilgrimages : data.destinations;
    const trip = trips.find((item) => item.id === tripId);
    if (trip) setSelectedTour({ ...trip, kind });
  }, [currentPath, data.destinations, data.pilgrimages, window.location.search]);

  const filteredDestinations = useMemo(() => {
    if (searchFilter) {
      return data.destinations.filter((place) => {
        const matchesDestination =
          !searchFilter.destination ||
          `${place.name} ${place.region}`.toLowerCase().includes(searchFilter.destination.toLowerCase());
        const matchesSeason =
          !searchFilter.season ||
          (place.seasons || [place.season]).some(
            (season) => season.toLowerCase() === searchFilter.season.toLowerCase(),
          );
        return matchesDestination && matchesSeason;
      });
    }
    if (!searchLabel) return data.destinations;
    return data.destinations.filter((place) =>
      `${place.name} ${place.state || ""} ${place.region} ${place.season}`
        .toLowerCase()
        .includes(searchLabel.toLowerCase()),
    );
  }, [data.destinations, searchFilter, searchLabel]);

  const pageDestinations = useMemo(() => {
    const query = routeSearch.trim().toLowerCase();
    if (!query) return data.destinations;
    return data.destinations.filter((place) =>
      `${place.name} ${place.state || ""} ${place.region}`.toLowerCase().includes(query),
    );
  }, [data.destinations, routeSearch]);

  const domesticStates = useMemo(() => [...new Set([
    ...data.states.map((state) => state.name),
    ...data.destinations.map((trip) => trip.state).filter(Boolean),
  ])].sort((first, second) => first.localeCompare(second)), [data.states, data.destinations]);
  const visibleDomesticTrips = useMemo(
    () => pageDestinations.filter((trip) => !domesticState || trip.state === domesticState),
    [pageDestinations, domesticState],
  );
  const pilgrimageStates = useMemo(() => [...new Set([
    ...data.states.map((state) => state.name),
    ...data.pilgrimages.map((trip) => trip.state).filter(Boolean),
  ])].sort((first, second) => first.localeCompare(second)), [data.states, data.pilgrimages]);
  const pilgrimageAttractionOptions = useMemo(() => pilgrimageState
    ? [...new Set([
      ...(data.attractions[pilgrimageState] || []),
      ...data.pilgrimages
        .filter((trip) => trip.state === pilgrimageState)
        .flatMap((trip) => trip.attractions || []),
    ])].sort((first, second) => first.localeCompare(second))
    : [], [data.attractions, data.pilgrimages, pilgrimageState]);
  const visiblePilgrimages = useMemo(() => data.pilgrimages.filter((trip) => {
    const matchesState = !pilgrimageState || trip.state === pilgrimageState;
    const matchesAttraction = !pilgrimageAttraction ||
      (trip.attractions || []).some((item) => item.toLowerCase() === pilgrimageAttraction.toLowerCase());
    return matchesState && matchesAttraction;
  }), [data.pilgrimages, pilgrimageState, pilgrimageAttraction]);
  const homeSlides = useMemo(
    () => buildHeroSlideQueue(data.siteContent?.home?.slides || []),
    [data.siteContent?.home?.slides],
  );
  const activeHomeSlide = homeSlides[homeSlideIndex] || homeSlides[0] || initialHomeSlide;
  const branding = data.siteContent?.branding || defaultBranding;
  const presentation = data.siteContent?.presentation || {};
  const homePresentation = { ...initialHomePresentation, ...presentation.home };
  const domesticPresentation = { ...initialDomesticPresentation, ...presentation.domestic };
  const pilgrimagePresentation = { ...initialPilgrimagePresentation, ...presentation.pilgrimage };
  const regionPresentation = presentation.region || {};
  const seasonPresentation = presentation.season || {};
  const brandWordmark = branding.wordmark || defaultBranding.wordmark;
  const brandAccent = branding.wordmarkAccent || "";
  const brandAccentIndex = brandAccent ? brandWordmark.lastIndexOf(brandAccent) : -1;
  const advanceHomeSlide = () => {
    if (homeSlides.length > 1) setHomeSlideIndex((index) => (index + 1) % homeSlides.length);
  };
  const domesticHero = data.siteContent?.domestic?.hero || initialDomesticHero;
  const pilgrimageHero = data.siteContent?.pilgrimage?.hero || initialPilgrimageHero;
  const aboutContent = data.siteContent?.about || {};
  const contactContent = data.siteContent?.contact || {};
  const contactFormFields = Array.isArray(contactContent.formFields) ? contactContent.formFields : [];
  const visibleContactFormFields = contactFormFields.filter((field) => field.visible !== false);
  const contactEmail = contactContent.contactEmail || "";
  const whatsappNumber = contactContent.whatsappNumber || "";
  const whatsappDigits = whatsappNumber.replace(/\D/g, "");
  const instagramUrl = contactContent.instagramUrl || "";

  const regionPage = data.regions.find((region) => region.id === regionId);
  const regionDestinations = useMemo(() => data.destinations.filter(
    (place) => place.region === regionPage?.name,
  ), [data.destinations, regionPage?.name]);
  const regionStates = useMemo(
    () => [...new Set(regionDestinations.map((place) => place.state).filter(Boolean))]
      .sort((first, second) => first.localeCompare(second)),
    [regionDestinations],
  );
  const visibleRegionDestinations = useMemo(
    () => regionDestinations.filter((place) => !selectedState || place.state === selectedState),
    [regionDestinations, selectedState],
  );
  const seasonPage = data.seasons.find((season) => season.id === seasonId);
  const seasonTerms = useMemo(() => seasonPage
    ? new Set([
      seasonPage.id,
      seasonPage.name,
      seasonPage.name.split(" ")[0],
    ].map((value) => String(value || "").toLowerCase()))
    : new Set(), [seasonPage]);
  const seasonTrips = useMemo(() => seasonPage?.id === "spiritual"
    ? data.pilgrimages
    : seasonPage
      ? data.destinations.filter((place) =>
        (place.seasons || [place.season]).some(
          (season) => seasonTerms.has(String(season).toLowerCase()),
        ),
      )
      : [], [seasonPage, data.pilgrimages, data.destinations, seasonTerms]);
  const seasonStates = useMemo(
    () => [...new Set(seasonTrips.map((trip) => trip.state).filter(Boolean))]
      .sort((first, second) => first.localeCompare(second)),
    [seasonTrips],
  );
  const visibleSeasonTrips = useMemo(
    () => seasonTrips.filter((trip) => !selectedState || trip.state === selectedState),
    [seasonTrips, selectedState],
  );

  const goTo = (id) => {
    setMenuOpen(false);
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const searchTrips = () => {
    const criteria = {
      destination: destination.trim(),
      season: presentation.monthToSeason?.[month] || "",
    };
    setSearchFilter(criteria);
    setSearchLabel([criteria.destination, month].filter(Boolean).join(" · ") || "All destinations");
    goTo("destinations");
  };

  const searchDomestic = (term) => {
    const query = term ? `?search=${encodeURIComponent(term)}` : "";
    window.location.href = `/domestic${query}`;
  };

  const openTrip = (trip, kind = "pilgrimage") => {
    setSelectedTour({ ...trip, kind });
    const basePath = kind === "pilgrimage" ? "/pilgrimage" : "/domestic";
    window.history.replaceState({}, "", `${basePath}?trip=${encodeURIComponent(trip.id)}`);
  };

  const closeTrip = () => {
    setSelectedTour(null);
    if (window.location.search) {
      window.history.replaceState({}, "", window.location.pathname);
    }
  };

  const planTrip = (name, travelers) => {
    closeTrip();
    const query = new URLSearchParams({ destination: name, travelers });
    window.location.href = `/contact?${query.toString()}`;
  };

  const reviewLead = (event) => {
    event.preventDefault();
    setLeadState({ status: "idle", message: "" });
    setConfirmationOpen(true);
  };

  const sendLead = async () => {
    const deliveryMethod = ["whatsapp", "email"].includes(lead.deliveryMethod)
      ? lead.deliveryMethod
      : "whatsapp";
    const message = [
      "Hello SeasonSights, I would like help planning a trip.",
      ...visibleContactFormFields.filter((field) => !["email", "message"].includes(field.id)).map((field) => {
        const value = getLeadFieldValue(lead, field.id).trim();
        if (!value) return "";
        const displayValue = field.id === "deliveryMethod"
          ? deliveryMethod === "email" ? "Email" : "WhatsApp"
          : value;
        return `${field.label}: ${displayValue}`;
      }),
      lead.customFields?.email ? `Email address: ${lead.customFields.email.trim()}` : "",
      lead.customFields?.message ? `Message: ${lead.customFields.message.trim()}` : "",
    ].filter(Boolean).join("\n");
    const subject = `Travel enquiry${lead.destination.trim() ? `: ${lead.destination.trim()}` : ""}`;
    const whatsappUrl = createWhatsAppChatUrl(whatsappNumber, message);
    const destinationUrl = deliveryMethod === "email"
      ? `mailto:${contactEmail.trim()}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(message)}`
      : whatsappUrl;
    if (deliveryMethod === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail.trim())) {
      setLeadState({ status: "error", message: "The contact email is missing or invalid. Please contact us directly." });
      return;
    }
    if (deliveryMethod === "whatsapp" && !whatsappUrl) {
      setLeadState({ status: "error", message: "The WhatsApp number is missing or invalid. Please contact us directly." });
      return;
    }
    const contactWindow = window.open(destinationUrl, "_blank");
    if (!contactWindow) {
      setLeadState({ status: "error", message: "Allow pop-ups to open WhatsApp or email with your query." });
      return;
    }
    contactWindow.opener = null;
    setConfirmationOpen(false);
    setLeadState({ status: "sending", message: "" });
    const customFields = Object.fromEntries(visibleContactFormFields
      .filter((field) => !["name", "phone", "destination", "travelDate", "travelers", "deliveryMethod", "email", "message"].includes(field.id))
      .map((field) => [field.id, getLeadFieldValue(lead, field.id)]));
    if (lead.customFields?.email) customFields.email = lead.customFields.email.trim();
    if (lead.customFields?.message) customFields.message = lead.customFields.message.trim();
    try {
      const response = await fetch(`${API_BASE}/leads`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...lead, customFields, deliveryMethod }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not send your request.");
      const methodName = deliveryMethod === "email" ? "Email" : "WhatsApp";
      setLeadState({ status: "success", message: `${methodName} opened with your details. Press Send there to deliver your query.` });
      setLead((current) => ({ ...current, name: "", phone: "", customFields: {} }));
    } catch (error) {
      setLeadState({ status: "error", message: `Your ${deliveryMethod} draft is open, but we couldn't record the request: ${error.message}` });
    }
  };

  return (
    <>
      {loadError && (
        <div className="api-error" role="alert">
          We couldn't load the latest tours: {loadError} Please refresh to try again.
        </div>
      )}
      <header className="site-header">
        <a className="brand" href="/" aria-label={brandWordmark}>
          <img
            className="brand-logo"
            src={branding.logoUrl || defaultLogoUrl}
            alt={branding.logoAlt || defaultBranding.logoAlt}
            width="230"
            height="62"
            loading="eager"
          />
        </a>
        <button
          className="menu-toggle"
          aria-label={menuOpen ? "Close navigation" : "Open navigation"}
          onClick={() => setMenuOpen((open) => !open)}
        >
          {menuOpen ? <X size={21} /> : <Menu size={21} />}
        </button>
        <nav className={menuOpen ? "main-nav nav-open" : "main-nav"} aria-label="Main navigation">
          {sections.map(([key, path]) => (
            <a
              key={key}
              className={`nav-link${currentPath === path ? " nav-active" : ""}`}
              href={path}
              onClick={() => setMenuOpen(false)}
            >
              {presentation.navigation?.[key] || defaultNavigationLabels[key]}
            </a>
          ))}
        </nav>
        <div className="header-actions">
          <button
            className="icon-search"
            aria-label="Search destinations"
            aria-expanded={searchOpen}
            aria-controls="header-search-dropdown"
            onClick={() => setSearchOpen((open) => !open)}
          >
            <Search size={19} />
          </button>
          <button
            className="admin-login-trigger"
            aria-label="Admin login"
            title="Admin login"
            onClick={() => setAdminLoginOpen(true)}
          >
            <UserRound size={18} />
          </button>
          <a className="button button-orange header-cta" href="/contact#trip-plan">
            <Plane size={15} /> {branding.headerCta || defaultBranding.headerCta}
          </a>
        </div>
        {searchOpen && (
          <HeaderSearch
            destinations={data.destinations}
            onClose={() => setSearchOpen(false)}
            onSearch={searchDomestic}
          />
        )}
      </header>

      {currentPath === "/" ? (
      <main>
        <section className="hero" id="home">
          <HeroMedia
            key={activeHomeSlide.id || homeSlideIndex}
            className="hero-image"
            src={activeHomeSlide.src}
            mediaType={activeHomeSlide.mediaType}
            videoLoop={activeHomeSlide.videoLoop === true}
            alt={activeHomeSlide.alt}
            priority
            onEnded={advanceHomeSlide}
            onError={advanceHomeSlide}
          />
          <div className="hero-shade" />
          <div className="hero-content page-width">
            <p className="hero-eyebrow">{activeHomeSlide.eyebrow}</p>
            <h1>
              {activeHomeSlide.title}
              {activeHomeSlide.highlight && (
                <>
                  <br />
                  <em>{activeHomeSlide.highlight}</em>
                </>
              )}
            </h1>
            <p className="hero-copy">{activeHomeSlide.copy}</p>
            <div className="hero-actions">
              <a className="button button-orange" href="/domestic">
                {homePresentation.domesticAction} <ArrowRight size={16} />
              </a>
              <a className="button button-outline" href="/pilgrimage">
                {homePresentation.pilgrimageHeroAction} <ArrowRight size={16} />
              </a>
            </div>
            {homeSlides.length > 1 && (
              <div className="hero-slide-indicators" aria-label="Homepage hero slides">
                {homeSlides.map((slide, index) => (
                  <button
                    key={slide.id || index}
                    className={index === homeSlideIndex ? "active" : ""}
                    aria-label={`Show slide ${index + 1}`}
                    aria-current={index === homeSlideIndex ? "true" : undefined}
                    onClick={() => setHomeSlideIndex(index)}
                  />
                ))}
              </div>
            )}
          </div>
          <div className="search-wrap page-width" id="search">
            <div className="trip-search">
              <DropdownField
                title="Destination"
                icon={MapPin}
                value={destination}
                placeholder="Where to?"
                searchable
                onChange={setDestination}
                options={[
                  { value: "", label: "Any destination" },
                  ...data.destinations.map((place) => ({
                    value: place.name,
                    label: `${place.name} · ${place.state || place.region}`,
                  })),
                ]}
              />
              <DropdownField
                title="Travel Month"
                icon={CalendarDays}
                value={month}
                placeholder="Select Month"
                onChange={setMonth}
                options={[
                  { value: "", label: "Any month" },
                  ...months.map((value) => ({ value, label: value })),
                ]}
              />
              <DropdownField
                title="Travellers"
                icon={UsersRound}
                value={travelers}
                placeholder="Select travellers"
                onChange={setTravelers}
                options={["1 Adult", "2 Adults", "3 Adults", "4 Adults", "Family (2 Adults, 2 Children)"].map(
                  (value) => ({ value, label: value }),
                )}
              />
              <button className="button button-orange search-button" onClick={searchTrips}>
                <Search size={16} /> Search
              </button>
            </div>
          </div>
        </section>

        <section className="packages-section page-width" id="packages">
          <SectionHeading
            eyebrow={homePresentation.packagesEyebrow}
            title={homePresentation.packagesTitle}
            action={homePresentation.packagesAction}
            onAction={() => goTo("why-us")}
          />
          <div className="package-grid">
            {data.packages.map((item) => (
            <a
                className={`package-card package-${item.theme}`}
                key={item.id}
              href={item.href}
              aria-label={`Explore ${item.title}`}
              >
                <Image src={item.image} alt={item.title || "SeasonSights travel package"} />
                <span className="package-overlay" />
                <span className="package-content">
                  <span className="package-icon">
                    {item.icon === "mountain" ? (
                      <Mountain size={26} />
                    ) : (
                      <Flower2 size={26} />
                    )}
                  </span>
                  <span className="package-text">
                    <strong>{item.title}</strong>
                    <span>{item.description}</span>
                    <span className="package-button">
                      {item.label} <ArrowRight size={14} />
                    </span>
                  </span>
                </span>
              </a>
            ))}
            {!data.packages.length && (
              isContentLoading ? (
                <CollectionLoading label="featured packages" />
              ) : loadError ? (
                <CollectionEmpty message="Featured packages could not be loaded. Please try again." />
              ) : (
                <CollectionEmpty message="No featured packages are available yet." />
              )
            )}
          </div>
        </section>

        <section className="destinations-section section-tint" id="destinations">
          <div className="page-width">
            <SectionHeading
              eyebrow={searchLabel
                ? formatCopy(homePresentation.searchResultsEyebrow, { searchLabel })
                : homePresentation.destinationsEyebrow}
              title={homePresentation.destinationsTitle}
              action={homePresentation.destinationsAction}
              onAction={() => (window.location.href = "/domestic")}
            />
            {filteredDestinations.length ? (
              <DestinationGrid places={filteredDestinations} onOpenTrip={openTrip} />
            ) : isContentLoading ? (
              <CollectionLoading label="destinations" />
            ) : loadError ? (
              <CollectionEmpty message="Destination trips could not be loaded. Please try again." />
            ) : (
              <div className="empty-results">
                No exact match for that search yet. Try another destination or browse all packages.
                <button
                  className="text-link"
                  onClick={() => {
                    setSearchLabel("");
                    setSearchFilter(null);
                    setDestination("");
                    setMonth("");
                  }}
                >
                  Show all tours
                </button>
              </div>
            )}
          </div>
        </section>

        <section className="pilgrimage-section" id="pilgrimage">
          <Image
            className="pilgrimage-backdrop"
            src={data.pilgrimages[0]?.image}
            alt={data.pilgrimages[0]?.name ? `${data.pilgrimages[0].name} pilgrimage journey` : "Pilgrimage journey"}
          />
          <div className="pilgrimage-wash" />
          <div className="pilgrimage-inner page-width">
            <div className="pilgrimage-copy">
              <span className="om-mark" aria-hidden="true">ॐ</span>
              <p className="eyebrow">{homePresentation.pilgrimageEyebrow}</p>
              <h2>{homePresentation.pilgrimageTitle}</h2>
              <p>{homePresentation.pilgrimageCopy}</p>
              <a className="button button-orange" href="/pilgrimage">
                {homePresentation.pilgrimageAction} <ArrowRight size={15} />
              </a>
            </div>
            {data.pilgrimages.length ? (
              <PilgrimageGrid trips={data.pilgrimages} onOpenTrip={openTrip} />
            ) : isContentLoading ? (
              <CollectionLoading label="pilgrimage packages" />
            ) : loadError ? (
              <CollectionEmpty message="Pilgrimage packages could not be loaded. Please try again." />
            ) : (
              <CollectionEmpty message="No pilgrimage packages are available yet." />
            )}
          </div>
        </section>

        <section className="discover-section page-width" id="regions">
          <div className="regions-column">
            <SectionHeading eyebrow={homePresentation.regionsEyebrow} title={homePresentation.regionsTitle} />
            <div className="region-grid">
                {data.regions.map((region) => (
                  <a
                  className="region-card"
                  key={region.id}
                    href={`/regions/${region.id}`}
                    aria-label={`Explore trips in ${region.name}`}
                >
                  <Image src={region.image} alt={region.name} />
                  <span className="region-overlay" />
                  <span className="region-caption">
                    <strong>{region.name}</strong>
                    <small>{region.places}</small>
                  </span>
                  <span className="region-go" aria-hidden="true"><ArrowUpRight size={14} /></span>
                </a>
              ))}
              {!data.regions.length && (
                isContentLoading ? (
                  <CollectionLoading label="travel regions" />
                ) : loadError ? (
                  <CollectionEmpty message="Travel regions could not be loaded. Please try again." />
                ) : (
                  <CollectionEmpty message="No travel regions are available yet." />
                )
              )}
            </div>
          </div>
          <div className="seasons-column">
            <SectionHeading eyebrow={homePresentation.seasonsEyebrow} title={homePresentation.seasonsTitle} />
            <div className="season-grid">
              {data.seasons.map((season) => (
                <a
                  className={`season-card season-${season.color}`}
                  key={season.id}
                  href={`/seasons/${season.id}`}
                  aria-label={`Explore ${season.name} recommendations`}
                >
                  <span className="season-icon">
                    {season.icon === "snowflake" ? (
                      <Snowflake size={20} />
                    ) : season.icon === "sun" ? (
                      <Sun size={20} />
                    ) : season.icon === "cloud-rain" ? (
                      <Wind size={20} />
                    ) : (
                      <Flower2 size={20} />
                    )}
                  </span>
                  <strong>{season.name}</strong>
                  <small>{season.places}</small>
                </a>
              ))}
              {!data.seasons.length && (
                isContentLoading ? (
                  <CollectionLoading label="seasonal guides" />
                ) : loadError ? (
                  <CollectionEmpty message="Seasonal guides could not be loaded. Please try again." />
                ) : (
                  <CollectionEmpty message="No seasonal guides are available yet." />
                )
              )}
            </div>
          </div>
        </section>

        <section className="why-section" id="why-us">
          <div className="page-width">
            <h2>{homePresentation.whyTitle}</h2>
            <WhyChooseGrid items={presentation.features} />
          </div>
        </section>

        <section className="contact-banner" id="contact">
          <Image
            className="contact-backdrop"
            src={contactContent.hero?.src}
            alt={contactContent.hero?.title || "SeasonSights travel planning"}
          />
          <div className="contact-overlay" />
          <div className="contact-inner page-width">
            <div className="contact-copy">
              <h2>{homePresentation.contactTitle}</h2>
              <p>{homePresentation.contactCopy}</p>
            </div>
            <LeadForm fields={contactFormFields} lead={lead} setLead={setLead} leadState={leadState} onReview={reviewLead} />
          </div>
        </section>
      </main>
      ) : regionId ? (
        regionPage ? (
          <main>
            <PageHero
              key={`region:${regionId}`}
              slides={data.siteContent?.regionPages?.[regionId]?.slides}
              image={regionPage.image}
              alt={`${regionPage.name} travel landscape`}
              eyebrow={regionPresentation.heroEyebrow}
              title={`${regionPage.name} ${regionPresentation.heroTitleSuffix}`}
              copy={`${regionPresentation.heroCopyPrefix} ${regionPage.places}.`}
            />
            <section className="interior-content page-width curated-content">
              <SectionHeading
                eyebrow={formatCopy(regionPresentation.listEyebrow, {
                  trips: regionDestinations.length,
                  states: regionStates.length,
                })}
                title={
                  selectedState
                    ? formatCopy(regionPresentation.filteredTitle, { state: selectedState })
                    : formatCopy(regionPresentation.listTitle, { region: regionPage.name })
                }
                action={selectedState ? "Show all states" : undefined}
                onAction={selectedState ? () => setSelectedState("") : undefined}
              />
              <StateFilter
                id="region-state-filter"
                states={regionStates}
                trips={regionDestinations}
                selectedState={selectedState}
                onChange={setSelectedState}
                loading={isContentLoading}
              />
                {visibleRegionDestinations.length ? (
                <DestinationGrid places={visibleRegionDestinations} onOpenTrip={openTrip} />
                ) : isContentLoading ? (
                  <CollectionLoading label="regional trips" />
                ) : loadError ? (
                  <CollectionEmpty message="Regional trips could not be loaded. Please try again." />
              ) : (
                <p className="empty-results">No trips are available for this state yet.</p>
              )}
            </section>
          </main>
        ) : (
          <main className="interior-content page-width not-found-page">
            <p className="eyebrow">{data.regions.length ? "Region not found" : "Loading regional trips"}</p>
            <h1>{data.regions.length ? "We couldn't find that region." : "Please wait a moment."}</h1>
            {data.regions.length > 0 && (
              <a className="button button-orange" href="/#regions">Browse all regions <ArrowRight size={15} /></a>
            )}
          </main>
        )
      ) : seasonId ? (
        seasonPage ? (
          <main>
            <PageHero
              key={`season:${seasonId}`}
              slides={data.siteContent?.seasonPages?.[seasonId]?.slides}
              image={seasonPage.image}
              alt={`${seasonPage.name} in India`}
              eyebrow={seasonPresentation.heroEyebrow}
              title={seasonPage.name}
              copy={`${seasonPresentation.heroCopyPrefix} ${seasonPage.places}.`}
            />
            <section className="interior-content page-width curated-content">
              <SectionHeading
                eyebrow={seasonPage.name}
                title={
                  selectedState
                    ? formatCopy(seasonPresentation.filteredTitle, { state: selectedState })
                    : seasonPage.id === "spiritual"
                      ? seasonPresentation.spiritualTitle
                      : formatCopy(seasonPresentation.listTitle, {
                        season: seasonPage.name.split(" ")[0].toLowerCase(),
                      })
                }
                action={selectedState ? "Show all states" : undefined}
                onAction={selectedState ? () => setSelectedState("") : undefined}
              />
              <StateFilter
                id="season-state-filter"
                states={seasonStates}
                trips={seasonTrips}
                selectedState={selectedState}
                onChange={setSelectedState}
                loading={isContentLoading}
              />
              {visibleSeasonTrips.length ? (
                seasonPage.id === "spiritual" ? (
                  <PilgrimageGrid trips={visibleSeasonTrips} onOpenTrip={openTrip} />
                ) : (
                  <DestinationGrid places={visibleSeasonTrips} onOpenTrip={openTrip} />
                )
              ) : isContentLoading ? (
                <CollectionLoading label={seasonPage.id === "spiritual" ? "pilgrimage journeys" : "seasonal trips"} />
              ) : loadError ? (
                <CollectionEmpty message="Trips could not be loaded. Please try again." />
              ) : (
                <p className="empty-results">
                  {seasonTrips.length
                    ? "No trips are available for this state."
                    : seasonPage.id === "spiritual"
                      ? "No sacred journeys are available yet."
                      : "No seasonal trips are available yet."}
                </p>
              )}
            </section>
          </main>
        ) : (
          <main className="interior-content page-width not-found-page">
            <p className="eyebrow">{data.seasons.length ? "Season not found" : "Loading seasonal trips"}</p>
            <h1>{data.seasons.length ? "We couldn't find that season." : "Please wait a moment."}</h1>
            {data.seasons.length > 0 && (
              <a className="button button-orange" href="/#regions">Browse all seasons <ArrowRight size={15} /></a>
            )}
          </main>
        )
      ) : currentPath === "/domestic" ? (
        <main>
          <PageHero
            key="domestic"
            variant="domestic"
            slides={data.siteContent?.domestic?.slides}
            image={domesticHero.src}
            mediaType={domesticHero.mediaType}
            videoLoop={domesticHero.videoLoop}
            alt={domesticHero.alt}
            eyebrow={domesticHero.eyebrow}
            title={domesticHero.title}
            copy={domesticHero.copy}
            imagePosition={domesticHero.imagePosition}
          />
          <section className="interior-content page-width">
            <SectionHeading
              eyebrow={routeSearch
                ? formatCopy(domesticPresentation.searchEyebrow, { search: routeSearch })
                : domesticPresentation.listEyebrow}
              title={routeSearch
                ? isContentLoading
                  ? `Searching for ${routeSearch}…`
                  : formatCopy(domesticPresentation.searchTitle, { count: visibleDomesticTrips.length })
                : domesticPresentation.listTitle}
              action={routeSearch || domesticState ? "Show all trips" : undefined}
              onAction={routeSearch || domesticState ? () => {
                setDomesticState("");
                window.location.href = "/domestic";
              } : undefined}
            />
            <StateFilter
              id="domestic-state-filter"
              states={domesticStates}
              trips={pageDestinations}
              selectedState={domesticState}
              onChange={setDomesticState}
              loading={isContentLoading}
            />
            {!data.destinations.length ? (
              isContentLoading ? (
                <CollectionLoading label="domestic trips" />
              ) : loadError ? (
                <CollectionEmpty message="Domestic trips could not be loaded. Please try again." />
              ) : (
                <CollectionEmpty message="No domestic trips are available yet." />
              )
            ) : visibleDomesticTrips.length ? (
              <DestinationGrid places={visibleDomesticTrips} onOpenTrip={openTrip} />
            ) : (
              <div className="empty-results">
                No domestic trips match the selected state or search. Try another state or browse all trips.
              </div>
            )}
          </section>
          <section className="interior-promo">
            <div className="page-width interior-promo-inner">
              <div>
                <p className="eyebrow">{domesticPresentation.promoEyebrow}</p>
                <h2>{domesticPresentation.promoTitle}</h2>
                <p>{domesticPresentation.promoCopy}</p>
              </div>
              <a className="button button-orange" href="/pilgrimage">{domesticPresentation.promoAction} <ArrowRight size={15} /></a>
            </div>
          </section>
        </main>
      ) : currentPath === "/pilgrimage" ? (
        <main>
          <PageHero
            key="pilgrimage"
            variant="pilgrimage"
            slides={data.siteContent?.pilgrimage?.slides}
            image={pilgrimageHero.src}
            mediaType={pilgrimageHero.mediaType}
            videoLoop={pilgrimageHero.videoLoop}
            alt={pilgrimageHero.alt}
            eyebrow={pilgrimageHero.eyebrow}
            title={pilgrimageHero.title}
            copy={pilgrimageHero.copy}
            imagePosition={pilgrimageHero.imagePosition}
          />
          <section className="interior-content pilgrimage-page-content page-width">
            <SectionHeading
              eyebrow={pilgrimagePresentation.listEyebrow}
              title={pilgrimageState
                ? formatCopy(pilgrimagePresentation.filteredTitle, { state: pilgrimageState })
                : pilgrimagePresentation.listTitle}
              action={pilgrimageState || pilgrimageAttraction ? "Clear filters" : undefined}
              onAction={pilgrimageState || pilgrimageAttraction ? () => {
                setPilgrimageState("");
                setPilgrimageAttraction("");
              } : undefined}
            />
            <div className="region-filter-bar pilgrimage-filters">
              <label htmlFor="pilgrimage-state-filter">Filter by state</label>
              <select
                id="pilgrimage-state-filter"
                value={pilgrimageState}
                onChange={(event) => {
                  setPilgrimageState(event.target.value);
                  setPilgrimageAttraction("");
                }}
              >
                <option value="">{isContentLoading ? "Loading packages…" : `All states (${data.pilgrimages.length})`}</option>
                {pilgrimageStates.map((state) => (
                  <option value={state} key={state}>
                    {state} ({data.pilgrimages.filter((trip) => trip.state === state).length})
                  </option>
                ))}
              </select>
              <label htmlFor="pilgrimage-attraction-filter">Temple / monument</label>
              <select
                id="pilgrimage-attraction-filter"
                value={pilgrimageAttraction}
                disabled={!pilgrimageState}
                onChange={(event) => setPilgrimageAttraction(event.target.value)}
              >
                <option value="">{pilgrimageState ? "All attractions in state" : "Choose a state first"}</option>
                {pilgrimageAttractionOptions.map((place) => <option value={place} key={place}>{place}</option>)}
              </select>
              <span aria-live="polite">{isContentLoading
                ? "Loading packages…"
                : `${visiblePilgrimages.length} ${visiblePilgrimages.length === 1 ? "package" : "packages"}`}</span>
            </div>
            {data.pilgrimages.length && visiblePilgrimages.length ? (
              <PilgrimageGrid trips={visiblePilgrimages} onOpenTrip={openTrip} />
            ) : data.pilgrimages.length ? (
              <p className="empty-results">No pilgrimage packages match this attraction yet.</p>
            ) : (
              isContentLoading ? (
                <CollectionLoading label="pilgrimage packages" />
              ) : loadError ? (
                <CollectionEmpty message="Pilgrimage packages could not be loaded. Please try again." />
              ) : (
                <CollectionEmpty message="No pilgrimage packages are available yet." />
              )
            )}
          </section>
        </main>
      ) : currentPath === "/about" ? (
        <main>
          <PageHero
            key="about"
            slides={aboutContent.slides}
            image={aboutContent.hero?.src}
            mediaType={aboutContent.hero?.mediaType}
            videoLoop={aboutContent.hero?.videoLoop}
            alt={aboutContent.hero?.alt}
            eyebrow={aboutContent.hero?.eyebrow}
            title={aboutContent.hero?.title}
            copy={aboutContent.hero?.copy}
            imagePosition={aboutContent.hero?.imagePosition}
          />
          <section className="interior-content page-width about-content">
            <div className="about-story">
              <p className="eyebrow">{aboutContent.storyEyebrow}</p>
              <h2>{aboutContent.storyTitle}</h2>
              <p>{aboutContent.storyCopy}</p>
              <a className="button button-orange" href="/domestic">{presentation.about?.action} <ArrowRight size={15} /></a>
            </div>
            <div className="about-values">
              <h2>{aboutContent.valuesTitle}</h2>
              <WhyChooseGrid items={presentation.features} />
            </div>
          </section>
        </main>
      ) : currentPath === "/contact" ? (
        <main>
          <PageHero
            key="contact"
            slides={contactContent.slides}
            image={contactContent.hero?.src}
            mediaType={contactContent.hero?.mediaType}
            videoLoop={contactContent.hero?.videoLoop}
            alt={contactContent.hero?.alt}
            eyebrow={contactContent.hero?.eyebrow}
            title={contactContent.hero?.title}
            copy={contactContent.hero?.copy}
            imagePosition={contactContent.hero?.imagePosition}
          />
          <section className="interior-content page-width contact-page-content">
            <div className="contact-page-intro">
              <p className="eyebrow">{contactContent.introEyebrow}</p>
              <h2>{contactContent.introTitle}</h2>
              <p>{contactContent.introCopy}</p>
              <div className="contact-page-details">
                <a href={`mailto:${contactEmail}`}><Mail size={16} /><span>{presentation.contact?.emailLabel}<strong>{contactEmail}</strong></span></a>
                <a href={`https://wa.me/${whatsappDigits}`} target="_blank" rel="noreferrer"><MessageCircle size={16} /><span>{presentation.contact?.whatsappLabel}<strong>{whatsappNumber}</strong></span></a>
                <a href={instagramUrl} target="_blank" rel="noreferrer"><Instagram size={16} /><span>{presentation.contact?.instagramLabel}<strong>{presentation.contact?.instagramAction}</strong></span></a>
              </div>
            </div>
            <LeadForm id="trip-plan" fields={contactFormFields} lead={lead} setLead={setLead} leadState={leadState} onReview={reviewLead} />
          </section>
        </main>
      ) : (
        <main className="interior-content page-width not-found-page">
          <p className="eyebrow">Page not found</p>
          <h1>We couldn't find that page.</h1>
          <a className="button button-orange" href="/">Back to Home <ArrowRight size={15} /></a>
        </main>
      )}

      <footer className="site-footer">
        <div className="footer-inner page-width">
          <a className="brand footer-brand" href="/">
            <BrandWordmark branding={branding} />
            <span className="brand-tagline">{branding.tagline}</span>
          </a>
          <nav className="footer-links" aria-label="Footer navigation">
            {sections.map(([key, path]) => (
              <a key={key} href={path}>{presentation.navigation?.[key]}</a>
            ))}
          </nav>
          <div className="social-links">
            <a href={branding.facebookUrl} aria-label="Facebook"><Facebook size={15} /></a>
            <a href={instagramUrl} target="_blank" rel="noreferrer" aria-label="Instagram"><Instagram size={15} /></a>
            <a href="/contact" aria-label="Contact us"><Heart size={15} /></a>
          </div>
          <span className="footer-motto">{branding.footerMotto}</span>
        </div>
      </footer>
      <button className="back-top" aria-label="Back to top" onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}>
        <ArrowDown size={16} />
      </button>
      {selectedTour && (
        <TourModal
          key={selectedTour.id}
          tour={selectedTour}
          onClose={closeTrip}
          onPlanTrip={planTrip}
        />
      )}
      {confirmationOpen && (
        <LeadConfirmationModal
          fields={contactFormFields}
          lead={lead}
          leadState={leadState}
          onClose={() => setConfirmationOpen(false)}
          onConfirm={sendLead}
        />
      )}
      {adminLoginOpen && (
        <Suspense fallback={null}>
          <AdminLoginModal
            onClose={() => setAdminLoginOpen(false)}
            onAuthenticated={() => {
              setAdminLoginOpen(false);
              window.location.href = "/admin/";
            }}
          />
        </Suspense>
      )}
    </>
  );
}

export default App;
