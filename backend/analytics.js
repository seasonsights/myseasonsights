import { createHmac } from "node:crypto";

const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const destinationIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,190}$/;
const intervalExpressions = {
  daily: "DATE_FORMAT(viewed_at, '%Y-%m-%d')",
  weekly: "DATE_FORMAT(DATE_SUB(DATE(viewed_at), INTERVAL WEEKDAY(viewed_at) DAY), '%Y-%m-%d')",
  monthly: "DATE_FORMAT(viewed_at, '%Y-%m')",
};
const dayMs = 24 * 60 * 60 * 1000;

function isValidDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function dateLabel(date) {
  return date.toISOString().slice(0, 10);
}

function buildPeriods(from, to, interval) {
  const firstDay = new Date(`${from}T00:00:00.000Z`);
  const lastDay = new Date(`${to}T00:00:00.000Z`);
  if (interval === "weekly") {
    firstDay.setUTCDate(firstDay.getUTCDate() - ((firstDay.getUTCDay() + 6) % 7));
    const periods = [];
    for (let cursor = firstDay; cursor <= lastDay; cursor = new Date(cursor.getTime() + 7 * dayMs)) {
      periods.push(dateLabel(cursor));
    }
    return periods;
  }
  if (interval === "monthly") {
    firstDay.setUTCDate(1);
    const periods = [];
    for (let cursor = firstDay; cursor <= lastDay; cursor.setUTCMonth(cursor.getUTCMonth() + 1)) {
      periods.push(cursor.toISOString().slice(0, 7));
    }
    return periods;
  }
  const periods = [];
  for (let cursor = firstDay; cursor <= lastDay; cursor = new Date(cursor.getTime() + dayMs)) {
    periods.push(dateLabel(cursor));
  }
  return periods;
}

export function normalizeAnalyticsFilters(query = {}, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  const defaultFrom = new Date(now.getTime() - 29 * dayMs).toISOString().slice(0, 10);
  const from = query.from === undefined ? defaultFrom : query.from;
  const to = query.to === undefined ? today : query.to;
  const interval = query.interval === undefined ? "daily" : query.interval;

  if (!isValidDate(from) || !isValidDate(to) || from > to) {
    throw new TypeError("Use a valid date range in YYYY-MM-DD format.");
  }
  if (Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`) > 365 * dayMs) {
    throw new TypeError("Analytics date ranges cannot exceed 366 days.");
  }
  if (!Object.hasOwn(intervalExpressions, interval)) {
    throw new TypeError("Choose daily, weekly, or monthly analytics.");
  }

  const endExclusive = new Date(Date.parse(`${to}T00:00:00.000Z`) + dayMs);
  return {
    from,
    to,
    interval,
    start: new Date(`${from}T00:00:00.000Z`),
    endExclusive,
  };
}

function cleanPagePath(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.length > 512) {
    throw new TypeError("A valid public page path is required.");
  }
  if (value.includes("\\") || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new TypeError("A valid public page path is required.");
  }
  const parsed = new URL(value, "https://analytics.invalid");
  if (parsed.origin !== "https://analytics.invalid" || /^\/(?:admin|api)(?:\/|$)/i.test(parsed.pathname)) {
    throw new TypeError("A valid public page path is required.");
  }
  return parsed.pathname.slice(0, 512);
}

function cleanReferrerOrigin(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.origin.slice(0, 255) : null;
  } catch {
    return null;
  }
}

export function validatePageView(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Invalid analytics event.");
  }
  for (const key of ["eventId", "visitorId", "sessionId"]) {
    if (typeof input[key] !== "string" || !uuidPattern.test(input[key])) {
      throw new TypeError("Invalid analytics event identifier.");
    }
  }
  if (!["mobile", "tablet", "desktop", "unknown"].includes(input.deviceCategory)) {
    throw new TypeError("Invalid device category.");
  }
  const pageTitle = typeof input.pageTitle === "string"
    ? input.pageTitle.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200)
    : "";
  const destinationType = input.destinationType === "destination" || input.destinationType === "pilgrimage"
    ? input.destinationType
    : null;
  const destinationId = destinationType &&
    typeof input.destinationId === "string" &&
    destinationIdPattern.test(input.destinationId)
    ? input.destinationId
    : null;

  return {
    eventId: input.eventId.toLowerCase(),
    visitorId: input.visitorId.toLowerCase(),
    sessionId: input.sessionId.toLowerCase(),
    pagePath: cleanPagePath(input.pagePath),
    pageTitle,
    referrerOrigin: cleanReferrerOrigin(input.referrer ?? input.referrerOrigin),
    deviceCategory: input.deviceCategory,
    destinationType: destinationId ? destinationType : null,
    destinationId,
  };
}

function hashIdentifier(secret, kind, value) {
  return createHmac("sha256", secret).update(`seasonsights-analytics:${kind}:`).update(value).digest("hex");
}

function numeric(value) {
  const result = Number(value || 0);
  return Number.isFinite(result) ? result : 0;
}

export function createTiDBAnalyticsRepository(database, secret) {
  if (!database || typeof secret !== "string" || !secret.length) {
    throw new TypeError("Analytics storage requires a database and a hashing secret.");
  }

  return {
    async recordPageView(input) {
      const event = validatePageView(input);
      await database.execute(
        `INSERT INTO analytics_events (
           event_id, visitor_hash, session_hash, page_path, page_title,
           referrer_origin, device_category, destination_type, destination_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE event_id = VALUES(event_id)`,
        [
          event.eventId,
          hashIdentifier(secret, "visitor", event.visitorId),
          hashIdentifier(secret, "session", event.sessionId),
          event.pagePath,
          event.pageTitle || null,
          event.referrerOrigin,
          event.deviceCategory,
          event.destinationType,
          event.destinationId,
        ],
      );
      return { tracked: true };
    },

    async getDashboard(query) {
      const filters = normalizeAnalyticsFilters(query);
      const parameters = [filters.start, filters.endExclusive];
      const periodExpression = intervalExpressions[filters.interval];
      const [
        [summaryRows],
        [timelineRows],
        [pageRows],
        [destinationRows],
        [sourceRows],
        [deviceRows],
      ] = await Promise.all([
        database.execute(
          `SELECT COUNT(DISTINCT session_hash) AS total_visitors,
             COUNT(DISTINCT visitor_hash) AS unique_visitors, COUNT(*) AS page_views
           FROM analytics_events WHERE viewed_at >= ? AND viewed_at < ?`,
          parameters,
        ),
        database.execute(
          `SELECT ${periodExpression} AS period,
             COUNT(DISTINCT session_hash) AS visitors,
             COUNT(DISTINCT visitor_hash) AS unique_visitors, COUNT(*) AS page_views
           FROM analytics_events WHERE viewed_at >= ? AND viewed_at < ?
           GROUP BY period ORDER BY period`,
          parameters,
        ),
        database.execute(
          `SELECT page_path AS path, MAX(page_title) AS title, COUNT(*) AS page_views,
             COUNT(DISTINCT visitor_hash) AS unique_visitors
           FROM analytics_events WHERE viewed_at >= ? AND viewed_at < ?
           GROUP BY page_path ORDER BY page_views DESC, path ASC LIMIT 10`,
          parameters,
        ),
        database.execute(
          `SELECT destination_type AS type, destination_id AS id, COUNT(*) AS page_views,
             COUNT(DISTINCT visitor_hash) AS unique_visitors
           FROM analytics_events
           WHERE viewed_at >= ? AND viewed_at < ? AND destination_id IS NOT NULL
           GROUP BY destination_type, destination_id
           ORDER BY page_views DESC, id ASC LIMIT 10`,
          parameters,
        ),
        database.execute(
          `SELECT COALESCE(referrer_origin, 'Direct') AS source, COUNT(*) AS page_views,
             COUNT(DISTINCT session_hash) AS visitors
           FROM analytics_events WHERE viewed_at >= ? AND viewed_at < ?
           GROUP BY source ORDER BY page_views DESC, source ASC LIMIT 10`,
          parameters,
        ),
        database.execute(
          `SELECT device_category AS device, COUNT(*) AS page_views,
             COUNT(DISTINCT session_hash) AS visitors
           FROM analytics_events WHERE viewed_at >= ? AND viewed_at < ?
           GROUP BY device_category ORDER BY page_views DESC, device ASC`,
          parameters,
        ),
      ]);
      const summary = summaryRows[0] || {};
      const timelineByPeriod = new Map(timelineRows.map((row) => [String(row.period), row]));

      return {
        from: filters.from,
        to: filters.to,
        interval: filters.interval,
        totals: {
          totalVisitors: numeric(summary.total_visitors),
          uniqueVisitors: numeric(summary.unique_visitors),
          pageViews: numeric(summary.page_views),
        },
        timeline: buildPeriods(filters.from, filters.to, filters.interval).map((period) => {
          const row = timelineByPeriod.get(period) || {};
          return {
            period,
            visitors: numeric(row.visitors),
            uniqueVisitors: numeric(row.unique_visitors),
            pageViews: numeric(row.page_views),
          };
        }),
        popularPages: pageRows.map((row) => ({
          path: row.path,
          title: row.title || "",
          pageViews: numeric(row.page_views),
          uniqueVisitors: numeric(row.unique_visitors),
        })),
        popularDestinations: destinationRows.map((row) => ({
          type: row.type,
          id: row.id,
          pageViews: numeric(row.page_views),
          uniqueVisitors: numeric(row.unique_visitors),
        })),
        trafficSources: sourceRows.map((row) => ({
          source: row.source,
          visitors: numeric(row.visitors),
          pageViews: numeric(row.page_views),
        })),
        deviceBreakdown: deviceRows.map((row) => ({
          device: row.device,
          visitors: numeric(row.visitors),
          pageViews: numeric(row.page_views),
        })),
      };
    },
  };
}

export function createMemoryAnalyticsRepository({ now = () => new Date() } = {}) {
  const events = new Map();
  return {
    async recordPageView(input) {
      const event = validatePageView(input);
      if (!events.has(event.eventId)) {
        events.set(event.eventId, { ...event, viewedAt: now() });
      }
      return { tracked: true };
    },
    async getDashboard(query) {
      const filters = normalizeAnalyticsFilters(query, now());
      const filtered = [...events.values()].filter((event) => (
        event.viewedAt >= filters.start && event.viewedAt < filters.endExclusive
      ));
      const byPeriod = new Map();
      const byPage = new Map();
      const byDestination = new Map();
      const bySource = new Map();
      const byDevice = new Map();
      const sessionIds = new Set(filtered.map((event) => event.sessionId));
      const visitorIds = new Set(filtered.map((event) => event.visitorId));

      const periodFor = (date) => {
        if (filters.interval === "monthly") return date.toISOString().slice(0, 7);
        const bucket = new Date(date);
        if (filters.interval === "weekly") {
          bucket.setUTCDate(bucket.getUTCDate() - ((bucket.getUTCDay() + 6) % 7));
        }
        return dateLabel(bucket);
      };
      const add = (map, key, visitorId, sessionId, pageViews = 1) => {
        let value = map.get(key);
        if (!value) {
          value = { pageViews: 0, visitors: new Set(), uniqueVisitors: new Set() };
          map.set(key, value);
        }
        value.pageViews += pageViews;
        if (visitorId) value.uniqueVisitors.add(visitorId);
        if (sessionId) value.visitors.add(sessionId);
        return value;
      };

      for (const event of filtered) {
        const period = periodFor(event.viewedAt);
        add(byPeriod, period, event.visitorId, event.sessionId);
        const page = add(byPage, event.pagePath, event.visitorId, event.sessionId);
        page.title = event.pageTitle || page.title || "";
        if (event.destinationId) {
          const key = `${event.destinationType}:${event.destinationId}`;
          add(byDestination, key, event.visitorId, event.sessionId);
        }
        add(bySource, event.referrerOrigin || "Direct", event.visitorId, event.sessionId);
        add(byDevice, event.deviceCategory, event.visitorId, event.sessionId);
      }
      const orderedRows = (map) => [...map.entries()]
        .sort((left, right) => right[1].pageViews - left[1].pageViews || left[0].localeCompare(right[0]))
        .slice(0, 10);
      const toCount = (value) => ({
        visitors: value.visitors.size,
        uniqueVisitors: value.uniqueVisitors.size,
        pageViews: value.pageViews,
      });

      return {
        from: filters.from,
        to: filters.to,
        interval: filters.interval,
        totals: {
          totalVisitors: sessionIds.size,
          uniqueVisitors: visitorIds.size,
          pageViews: filtered.length,
        },
        timeline: buildPeriods(filters.from, filters.to, filters.interval).map((period) => ({
          period,
          ...toCount(byPeriod.get(period) || { visitors: new Set(), uniqueVisitors: new Set(), pageViews: 0 }),
        })),
        popularPages: orderedRows(byPage).map(([path, value]) => ({
          path, title: value.title, pageViews: value.pageViews, uniqueVisitors: value.uniqueVisitors.size,
        })),
        popularDestinations: orderedRows(byDestination).map(([key, value]) => {
          const [type, id] = key.split(":");
          return { type, id, pageViews: value.pageViews, uniqueVisitors: value.uniqueVisitors.size };
        }),
        trafficSources: orderedRows(bySource).map(([source, value]) => ({
          source, ...toCount(value),
        })),
        deviceBreakdown: orderedRows(byDevice).map(([device, value]) => ({
          device, ...toCount(value),
        })),
      };
    },
  };
}
