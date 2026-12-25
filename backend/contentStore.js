import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  destinations,
  indianStates,
  packages,
  pilgrimages,
  regions,
  seasons,
  stateAttractions,
  siteContent,
} from "./data.js";
import {
  initializeTiDB,
  isTiDBConfigured,
  loadTiDBReferenceData,
  loadTiDBRelationalContent,
  migrateTiDBContentToRelational,
  saveTiDBRelationalContent,
  seedMissingTiDBContent,
} from "./tidbStore.js";
import { normalizeHeroVideoSlide } from "../shared/heroVideo.js";

const backendDirectory = path.dirname(fileURLToPath(import.meta.url));
const storePath = path.join(backendDirectory, "storage", "content.json");

const defaultContent = {
  packages,
  destinations,
  pilgrimages,
  regions,
  seasons,
  siteContent,
};

let currentContent;
let currentReferenceData;
let contentLoadedAt = 0;
let referenceDataLoadedAt = 0;
const relationalContentCacheMs = 10_000;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

const regionPageSources = {
  north: ["north", "northwest"],
  east: ["east", "northeast"],
  west: ["west", "central"],
  south: ["south", "southeast", "southwest"],
};
const groupPriceKeys = ["1", "2", "3", "4", "5", "family"];
const tripTypePriceKeys = ["office", "family", "bachelor"];
const groupPriceDiscountKeys = ["1", "2", "3", "4", "5"];
const discountPercentages = new Set(Array.from({ length: 11 }, (_, index) => index * 10));

function normalizeGroupPrices(trip) {
  const savedPrices = trip.groupPrices && typeof trip.groupPrices === "object" && !Array.isArray(trip.groupPrices)
    ? trip.groupPrices
    : {};
  const legacySinglePrice = String(trip.price || "").replace(/\D/g, "");
  trip.groupPrices = Object.fromEntries(groupPriceKeys.map((key) => {
    if (Object.prototype.hasOwnProperty.call(savedPrices, key)) {
      return [key, savedPrices[key]];
    }
    return [key, key === "1" && legacySinglePrice ? Number(legacySinglePrice) : null];
  }));
}

function normalizeTripTypePrices(trip) {
  const savedPrices = trip.tripTypePrices && typeof trip.tripTypePrices === "object" && !Array.isArray(trip.tripTypePrices)
    ? trip.tripTypePrices
    : {};
  trip.tripTypePrices = Object.fromEntries(tripTypePriceKeys.map((key) => {
    const amount = Number(String(savedPrices[key] ?? "").replace(/\D/g, ""));
    return [key, Number.isSafeInteger(amount) && amount > 0 ? amount : null];
  }));
}

function normalizeDiscounts(trip, property, keys) {
  const savedDiscounts = trip[property] && typeof trip[property] === "object" && !Array.isArray(trip[property])
    ? trip[property]
    : {};
  trip[property] = Object.fromEntries(keys.map((key) => {
    const discount = Number(savedDiscounts[key]);
    return [key, discountPercentages.has(discount) ? discount : 0];
  }));
}

function normalizeContactFormFields(contact) {
  const defaultFields = clone(siteContent.contact.formFields);
  if (!Array.isArray(contact.formFields)) {
    contact.formFields = defaultFields;
    return;
  }

  const seenIds = new Set();
  contact.formFields = contact.formFields.slice(0, 40).flatMap((field) => {
    if (!field || typeof field !== "object" || Array.isArray(field)) return [];
    const id = typeof field.id === "string" ? field.id.trim().slice(0, 64) : "";
    const label = typeof field.label === "string" ? field.label.trim().slice(0, 80) : "";
    if (!/^[a-zA-Z0-9_-]+$/.test(id) || !label || seenIds.has(id)) return [];
    seenIds.add(id);

    const type = id === "deliveryMethod"
      ? "select"
      : ["text", "date", "select"].includes(field.type)
        ? field.type
        : "text";
    const options = id === "deliveryMethod"
      ? ["WhatsApp", "Email"]
      : Array.isArray(field.options)
        ? [...new Set(field.options
          .filter((option) => typeof option === "string")
          .map((option) => option.trim().slice(0, 100))
          .filter(Boolean))].slice(0, 30)
        : [];
    return [{
      id,
      label,
      type,
      required: field.required === true,
      visible: field.visible !== false,
      options,
    }];
  });
}

function normalizeRegionPages(siteContent) {
  if (siteContent.regionPagesSchemaVersion === 1) return;

  const savedPages = siteContent.regionPages;
  const regionPages = savedPages && typeof savedPages === "object" && !Array.isArray(savedPages)
    ? savedPages
    : {};
  const migratedPages = {};

  for (const [regionId, sourceIds] of Object.entries(regionPageSources)) {
    const sourceSections = sourceIds.map((id) => regionPages[id]).filter(Boolean);
    const slides = sourceSections.flatMap((section) => (
      Array.isArray(section.slides) && section.slides.length
        ? section.slides
        : section.hero
          ? [section.hero]
          : []
    ));
    if (!slides.length) continue;

    migratedPages[regionId] = {
      ...(regionPages[regionId] || {}),
      hero: slides[0],
      slides,
    };
  }

  siteContent.legacyRegionPages = {
    ...(siteContent.legacyRegionPages || {}),
    ...regionPages,
  };
  siteContent.regionPages = migratedPages;
  siteContent.regionPagesSchemaVersion = 1;
}

function validateContent(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Content must be an object.");
  }
  for (const key of ["packages", "destinations", "pilgrimages", "regions", "seasons"]) {
    if (!Array.isArray(value[key])) {
      throw new Error(`Content field "${key}" must be an array.`);
    }
  }
  if (!value.siteContent || typeof value.siteContent !== "object" || Array.isArray(value.siteContent)) {
    throw new Error('Content field "siteContent" must be an object.');
  }
  return value;
}

function normalizeHeroVideoSlides(content) {
  const visit = (value) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (value.mediaType === "video") {
      normalizeHeroVideoSlide(value);
    } else {
      delete value.videoPlatform;
      delete value.videoEmbedUrl;
      delete value.videoLoop;
    }
    Object.values(value).forEach(visit);
  };
  visit(content.siteContent);
}

function normalizeGeography(value) {
  const regionByState = new Map(indianStates.map((state) => [state.name, state.region]));
  if (!Array.isArray(value.regions)) value.regions = clone(regions);
  for (const key of ["branding", "presentation"]) {
    if (!value.siteContent[key] || typeof value.siteContent[key] !== "object" || Array.isArray(value.siteContent[key])) {
      value.siteContent[key] = clone(siteContent[key]);
    }
  }
  const savedContact = value.siteContent.contact;
  value.siteContent.contact = {
    ...clone(siteContent.contact),
    ...(savedContact && typeof savedContact === "object" && !Array.isArray(savedContact) ? savedContact : {}),
  };
  normalizeContactFormFields(value.siteContent.contact);
  normalizeRegionPages(value.siteContent);
  for (const trip of [...value.destinations, ...value.pilgrimages]) {
    const region = regionByState.get(trip.state);
    if (region) trip.region = region;
    normalizeGroupPrices(trip);
    normalizeTripTypePrices(trip);
    normalizeDiscounts(trip, "groupPriceDiscounts", groupPriceDiscountKeys);
    normalizeDiscounts(trip, "tripTypePriceDiscounts", tripTypePriceKeys);
  }
  return value;
}

export async function initializeContentStore() {
  const useTiDB = await initializeTiDB();
  if (useTiDB) {
    let stored = await loadTiDBRelationalContent();
    let contentChanged = false;
    const hasRelationalContent = [
      stored.destinations,
      stored.pilgrimages,
      stored.packages,
      stored.regions,
      stored.seasons,
    ].some((items) => items.length > 0) || Object.keys(stored.siteContent).length > 0;
    if (!hasRelationalContent) {
      await migrateTiDBContentToRelational({
        states: indianStates,
        attractions: stateAttractions,
      });
      contentChanged = true;
    }
    const seeded = await seedMissingTiDBContent(siteContent, packages);
    if (contentChanged || seeded.siteContentRows > 0 || seeded.packageLinksSeeded > 0) {
      stored = await loadTiDBRelationalContent();
    }
    currentContent = validateContent(stored);
    contentLoadedAt = Date.now();
    return currentContent;
  }

  if (process.env.NODE_ENV === "production") {
    throw new Error("TiDB must be configured in production. Local JSON/default content is disabled.");
  }

  try {
    const stored = JSON.parse(await readFile(storePath, "utf8"));
    currentContent = normalizeGeography(validateContent(stored));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    currentContent = normalizeGeography(clone(defaultContent));
  }
  currentReferenceData = {
    states: clone(indianStates),
    attractions: clone(stateAttractions),
  };
  contentLoadedAt = Date.now();
  referenceDataLoadedAt = contentLoadedAt;
  return currentContent;
}

export function getContent() {
  if (!currentContent) {
    throw new Error("Content store has not been initialized.");
  }
  return currentContent;
}

export async function readContent({ refresh = false } = {}) {
  if (isTiDBConfigured() && (refresh || Date.now() - contentLoadedAt >= relationalContentCacheMs)) {
    currentContent = validateContent(await loadTiDBRelationalContent());
    contentLoadedAt = Date.now();
  }
  return getContent();
}

export async function readReferenceData({ refresh = false } = {}) {
  if (
    isTiDBConfigured() &&
    (refresh || !currentReferenceData || Date.now() - referenceDataLoadedAt >= relationalContentCacheMs)
  ) {
    currentReferenceData = await loadTiDBReferenceData();
    referenceDataLoadedAt = Date.now();
  }
  if (isTiDBConfigured()) return currentReferenceData;
  if (process.env.NODE_ENV === "production") {
    throw new Error("Relational state and attraction catalogs are required in production.");
  }
  return currentReferenceData || { states: clone(indianStates), attractions: clone(stateAttractions) };
}

export async function readPublicContent() {
  const [content, referenceData] = await Promise.all([readContent(), readReferenceData()]);
  return { ...content, ...referenceData };
}

export async function saveContent(value, auditActor = "Admin") {
  if (isTiDBConfigured()) {
    const nextContent = validateContent(clone(value));
    normalizeHeroVideoSlides(nextContent);
    currentContent = validateContent(await saveTiDBRelationalContent(nextContent, auditActor));
    contentLoadedAt = Date.now();
    return currentContent;
  }

  const nextContent = validateContent(clone(value));
  normalizeHeroVideoSlides(nextContent);
  normalizeGeography(nextContent);
  const directory = path.dirname(storePath);
  const temporaryPath = `${storePath}.${process.pid}.tmp`;

  await mkdir(directory, { recursive: true });
  await writeFile(temporaryPath, `${JSON.stringify(nextContent, null, 2)}\n`, "utf8");
  await rename(temporaryPath, storePath);
  currentContent = nextContent;
  contentLoadedAt = Date.now();
  return currentContent;
}
