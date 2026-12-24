function cleanText(value, fallback = "") {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.slice(0, 160) || fallback;
}

function setMeta(name, content, property = false) {
  if (!content) return;
  const selector = property ? `meta[property="${name}"]` : `meta[name="${name}"]`;
  let element = document.head.querySelector(selector);
  if (!element) {
    element = document.createElement("meta");
    element.setAttribute(property ? "property" : "name", name);
    document.head.append(element);
  }
  element.setAttribute("content", cleanText(content));
}

function setCanonical(url) {
  let element = document.head.querySelector('link[rel="canonical"]');
  if (!element) {
    element = document.createElement("link");
    element.setAttribute("rel", "canonical");
    document.head.append(element);
  }
  element.setAttribute("href", url);
}

function setJsonLd(id, data) {
  let element = document.getElementById(id);
  if (!element) {
    element = document.createElement("script");
    element.id = id;
    element.type = "application/ld+json";
    document.head.append(element);
  }
  element.textContent = JSON.stringify(data);
}

function removeJsonLd(id) {
  document.getElementById(id)?.remove();
}

function absoluteUrl(value, origin) {
  if (!value) return "";
  try {
    return new URL(value, origin).href;
  } catch {
    return "";
  }
}

function breadcrumbItems(origin, pathname, labels) {
  const parts = pathname.split("/").filter(Boolean);
  const items = [{ name: "Home", item: `${origin}/` }];
  let href = origin;
  parts.forEach((part, index) => {
    href += `/${part}`;
    items.push({ name: labels[index] || part, item: href });
  });
  return items.map((item, index) => ({
    "@type": "ListItem",
    position: index + 1,
    name: item.name,
    item: item.item,
  }));
}

export function getRouteSeo(data, location) {
  const pathname = location.pathname.replace(/\/+$/, "") || "/";
  const search = new URLSearchParams(location.search);
  const publicSiteUrl = import.meta.env?.VITE_PUBLIC_SITE_URL;
  const origin = (publicSiteUrl || location.origin).replace(/\/+$/, "");
  const branding = data.siteContent?.branding || {};
  const presentation = data.siteContent?.presentation || {};
  const brandName = cleanText(branding.wordmark || "SeasonSights", "SeasonSights");
  const brandTagline = cleanText(branding.tagline, "Every Season Has a Story");
  const defaultTitle = `${brandName} — ${brandTagline}`;
  const defaultDescription = cleanText(
    data.siteContent?.home?.slides?.[0]?.copy ||
      "Discover domestic holidays and pilgrimage journeys across India.",
  );

  let title = defaultTitle;
  let description = defaultDescription;
  let image = data.siteContent?.home?.slides?.[0]?.src || branding.logoUrl || "";
  let type = "website";
  let breadLabels = [];
  let touristData = null;
  let noIndex = false;

  if (pathname.startsWith("/admin")) {
    noIndex = true;
  } else if (pathname === "/domestic" || pathname === "/pilgrimage") {
    const kind = pathname.slice(1);
    const isPilgrimage = kind === "pilgrimage";
    const trips = isPilgrimage ? data.pilgrimages : data.destinations;
    const tripId = search.get("trip");
    const trip = tripId ? trips.find((item) => item.id === tripId) : null;
    if (trip) {
      title = `${trip.name} | ${brandName}`;
      description = cleanText(trip.overview || trip.description || trip.highlights?.join(", "), `${trip.name} travel package`);
      image = trip.image || trip.gallery?.[0] || "";
      type = "website";
      breadLabels = [isPilgrimage ? "Pilgrimage" : "Domestic", trip.name];
      touristData = {
        "@type": "TouristDestination",
        name: trip.name,
        description,
        image: image ? [absoluteUrl(image, origin)] : undefined,
        containedInPlace: trip.state ? { "@type": "AdministrativeArea", name: trip.state } : undefined,
      };
    } else {
      const section = data.siteContent?.[kind] || {};
      title = `${section.hero?.title || (isPilgrimage ? "Pilgrimage Packages" : "Domestic Trips")} | ${brandName}`;
      description = cleanText(section.hero?.copy, isPilgrimage ? "Explore pilgrimage journeys across India." : "Explore domestic travel packages across India.");
      image = section.hero?.src || image;
      breadLabels = [isPilgrimage ? "Pilgrimage" : "Domestic"];
    }
  } else if (pathname.startsWith("/regions/")) {
    const id = pathname.split("/")[2];
    const region = data.regions.find((item) => item.id === id);
    if (region) {
      title = `${region.name} Travel | ${brandName}`;
      description = cleanText(region.description || region.places || `${region.name} regional trips and holidays`);
      image = region.image || image;
      touristData = { "@type": "TouristDestination", name: region.name, description, image: image ? [absoluteUrl(image, origin)] : undefined };
      breadLabels = ["Regions", region.name];
    } else {
      noIndex = true;
      title = `Region Not Found | ${brandName}`;
      description = "The requested region could not be found.";
    }
  } else if (pathname.startsWith("/seasons/")) {
    const id = pathname.split("/")[2];
    const season = data.seasons.find((item) => item.id === id);
    if (season) {
      title = `${season.name} Travel | ${brandName}`;
      description = cleanText(season.description || season.places || `Travel ideas for ${season.name}`);
      image = season.image || image;
      touristData = { "@type": "TouristDestination", name: season.name, description, image: image ? [absoluteUrl(image, origin)] : undefined };
      breadLabels = ["Seasons", season.name];
    } else {
      noIndex = true;
      title = `Season Not Found | ${brandName}`;
      description = "The requested season could not be found.";
    }
  } else if (pathname === "/about") {
    const section = data.siteContent?.about || {};
    title = `${section.storyTitle || "About Us"} | ${brandName}`;
    description = cleanText(section.storyCopy, `Learn more about ${brandName}.`);
    image = section.hero?.src || image;
    breadLabels = ["About"];
  } else if (pathname === "/contact") {
    const section = data.siteContent?.contact || {};
    title = `${section.introTitle || "Contact"} | ${brandName}`;
    description = cleanText(section.introCopy, `Contact ${brandName} to plan your trip.`);
    image = section.hero?.src || image;
    breadLabels = ["Contact"];
  } else if (pathname !== "/") {
    noIndex = true;
    title = `Page Not Found | ${brandName}`;
    description = "The requested page could not be found.";
  }

  let pathnameForCanonical = pathname;
  if (pathname === "/domestic" || pathname === "/pilgrimage") {
    const tripId = search.get("trip");
    if (tripId) pathnameForCanonical += `?trip=${encodeURIComponent(tripId)}`;
  }
  const canonical = `${origin}${pathnameForCanonical}`;

  return {
    title,
    description,
    image: absoluteUrl(image, origin),
    canonical,
    type,
    noIndex,
    breadLabels,
    touristData,
  };
}

export function applyPageSeo(data, location = window.location) {
  const publicSiteUrl = import.meta.env?.VITE_PUBLIC_SITE_URL;
  const origin = (publicSiteUrl || location.origin).replace(/\/+$/, "");
  const branding = data.siteContent?.branding || {};
  const seo = getRouteSeo(data, location);
  document.title = seo.title;
  setCanonical(seo.canonical);
  setMeta("description", seo.description);
  setMeta("robots", seo.noIndex ? "noindex, follow" : "index, follow");
  setMeta("og:title", seo.title, true);
  setMeta("og:description", seo.description, true);
  setMeta("og:url", seo.canonical, true);
  setMeta("og:type", seo.type, true);
  setMeta("og:site_name", branding.wordmark || "SeasonSights", true);
  setMeta("og:image", seo.image, true);
  setMeta("twitter:card", seo.image ? "summary_large_image" : "summary");
  setMeta("twitter:title", seo.title);
  setMeta("twitter:description", seo.description);
  setMeta("twitter:image", seo.image);
  setMeta("theme-color", "#fffdf8");

  const organization = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": `${origin}/#organization`,
        name: branding.wordmark || "SeasonSights",
        url: `${origin}/`,
        logo: absoluteUrl(branding.logoUrl, origin) || undefined,
      },
      {
        "@type": "TravelAgency",
        "@id": `${origin}/#travelagency`,
        name: branding.wordmark || "SeasonSights",
        url: `${origin}/`,
        logo: absoluteUrl(branding.logoUrl, origin) || undefined,
        email: data.siteContent?.contact?.contactEmail || undefined,
      },
    ],
  };

  const pathname = location.pathname.replace(/\/+$/, "") || "/";
  if (pathname !== "/" && !seo.noIndex) {
    organization["@graph"].push({
      "@type": "BreadcrumbList",
      itemListElement: breadcrumbItems(origin, pathname, seo.breadLabels),
    });
  }
  if (seo.touristData) {
    organization["@graph"].push({
      ...seo.touristData,
      "@id": `${seo.canonical}#destination`,
      url: seo.canonical,
    });
  }
  setJsonLd("seasonsights-jsonld", organization);
  if (!seo.noIndex) return;
  removeJsonLd("seasonsights-jsonld");
  setJsonLd("seasonsights-jsonld", organization);
}
