import assert from "node:assert/strict";
import { test } from "node:test";
import { getRouteSeo } from "./seo.js";

const data = {
  packages: [{ id: "family", title: "Family Escapes", description: "Family travel", href: "/domestic" }],
  destinations: [{
    id: "goa",
    name: "Goa",
    state: "Goa",
    overview: "Beaches, heritage streets and relaxed coastal stays.",
    image: "/images/goa.jpg",
  }],
  pilgrimages: [{
    id: "kedarnath",
    name: "Kedarnath",
    state: "Uttarakhand",
    overview: "A paced Himalayan pilgrimage.",
    image: "/images/kedarnath.jpg",
  }],
  regions: [{ id: "north", name: "North India", description: "Mountain and heritage trips.", image: "/images/north.jpg" }],
  seasons: [{ id: "winter", name: "Winter", description: "Cool-season journeys.", image: "/images/winter.jpg" }],
  siteContent: {
    branding: { wordmark: "SeasonSights", tagline: "Every Season Has a Story", logoUrl: "/images/logo.jpg" },
    domestic: { hero: { title: "Domestic trips", copy: "Explore India.", src: "/images/domestic.jpg" } },
    pilgrimage: { hero: { title: "Pilgrimages", copy: "Travel with devotion.", src: "/images/pilgrimage.jpg" } },
    about: { storyTitle: "About us", storyCopy: "Thoughtful journeys.", hero: { src: "/images/about.jpg" } },
    contact: { introTitle: "Contact us", introCopy: "Plan a trip.", hero: { src: "/images/contact.jpg" } },
  },
};

test("creates unique database-backed destination and pilgrimage metadata", () => {
  const destination = getRouteSeo(data, {
    pathname: "/domestic",
    search: "?trip=goa",
    origin: "https://www.example.com",
  });
  assert.equal(destination.title, "Goa | SeasonSights");
  assert.match(destination.description, /Beaches/);
  assert.equal(destination.canonical, "https://www.example.com/domestic?trip=goa");
  assert.equal(destination.image, "https://www.example.com/images/goa.jpg");

  const pilgrimage = getRouteSeo(data, {
    pathname: "/pilgrimage",
    search: "?trip=kedarnath",
    origin: "https://www.example.com",
  });
  assert.equal(pilgrimage.title, "Kedarnath | SeasonSights");
  assert.match(pilgrimage.description, /Himalayan pilgrimage/);
});

test("creates region, season and static page metadata", () => {
  const region = getRouteSeo(data, { pathname: "/regions/north", search: "", origin: "https://www.example.com" });
  assert.equal(region.title, "North India Travel | SeasonSights");
  assert.equal(region.canonical, "https://www.example.com/regions/north");

  const season = getRouteSeo(data, { pathname: "/seasons/winter", search: "", origin: "https://www.example.com" });
  assert.equal(season.title, "Winter Travel | SeasonSights");

  const about = getRouteSeo(data, { pathname: "/about", search: "", origin: "https://www.example.com" });
  assert.equal(about.title, "About us | SeasonSights");
});

test("marks invalid and Admin routes as no-index", () => {
  assert.equal(getRouteSeo(data, { pathname: "/regions/missing", search: "", origin: "https://www.example.com" }).noIndex, true);
  assert.equal(getRouteSeo(data, { pathname: "/unknown", search: "", origin: "https://www.example.com" }).noIndex, true);
  assert.equal(getRouteSeo(data, { pathname: "/admin/", search: "", origin: "https://www.example.com" }).noIndex, true);
});
