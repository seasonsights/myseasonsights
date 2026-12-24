import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createMemoryAnalyticsRepository,
  createTiDBAnalyticsRepository,
  normalizeAnalyticsFilters,
  validatePageView,
} from "./analytics.js";

const visitorId = "11111111-1111-4111-8111-111111111111";
const sessionId = "22222222-2222-4222-8222-222222222222";

function event(overrides = {}) {
  return {
    eventId: "33333333-3333-4333-8333-333333333333",
    visitorId,
    sessionId,
    pagePath: "/domestic?trip=lake-tour&search=private",
    pageTitle: "Domestic Trips",
    referrer: "https://search.example/results?query=private",
    deviceCategory: "desktop",
    destinationType: "destination",
    destinationId: "lake-tour",
    ...overrides,
  };
}

test("validates and minimizes page-view fields", () => {
  const clean = validatePageView(event());
  assert.equal(clean.pagePath, "/domestic");
  assert.equal(clean.referrerOrigin, "https://search.example");
  assert.equal(clean.destinationId, "lake-tour");
  assert.equal(Object.hasOwn(clean, "password"), false);
  assert.throws(() => validatePageView(event({ pagePath: "/admin/login" })), /public page path/);
  assert.throws(() => validatePageView(event({ deviceCategory: "phone-model" })), /device category/);
  assert.throws(() => normalizeAnalyticsFilters({ from: "2026-02-31", to: "2026-03-01" }), /valid date range/);
  assert.throws(() => normalizeAnalyticsFilters({ from: "2025-01-01", to: "2026-01-02" }), /cannot exceed/);
});

test("deduplicates event IDs and computes date-filtered visitor and page aggregates", async () => {
  let now = new Date("2026-04-04T10:00:00.000Z");
  const repository = createMemoryAnalyticsRepository({ now: () => new Date(now) });
  const first = event();
  await repository.recordPageView(first);
  await repository.recordPageView(first);
  await repository.recordPageView(event({
    eventId: "44444444-4444-4444-8444-444444444444",
    pagePath: "/domestic",
    destinationType: null,
    destinationId: null,
    referrer: "",
  }));
  now = new Date("2026-04-05T12:00:00.000Z");
  await repository.recordPageView(event({
    eventId: "55555555-5555-4555-8555-555555555555",
    sessionId: "66666666-6666-4666-8666-666666666666",
    pagePath: "/contact",
    deviceCategory: "mobile",
    referrer: "",
    destinationType: null,
    destinationId: null,
  }));

  const daily = await repository.getDashboard({
    from: "2026-04-04",
    to: "2026-04-05",
    interval: "daily",
  });
  assert.deepEqual(daily.totals, { totalVisitors: 2, uniqueVisitors: 1, pageViews: 3 });
  assert.deepEqual(daily.timeline.map(({ period, visitors, pageViews }) => ({ period, visitors, pageViews })), [
    { period: "2026-04-04", visitors: 1, pageViews: 2 },
    { period: "2026-04-05", visitors: 1, pageViews: 1 },
  ]);
  assert.equal(daily.popularPages[0].path, "/domestic");
  assert.equal(daily.popularDestinations[0].id, "lake-tour");
  assert.ok(daily.trafficSources.some((row) => row.source === "https://search.example"));
  assert.equal(daily.deviceBreakdown.some((row) => row.device === "mobile"), true);

  const filtered = await repository.getDashboard({
    from: "2026-04-05",
    to: "2026-04-05",
    interval: "weekly",
  });
  assert.deepEqual(filtered.totals, { totalVisitors: 1, uniqueVisitors: 1, pageViews: 1 });
  assert.equal(filtered.timeline.length, 1);
  assert.equal(filtered.timeline[0].period, "2026-03-30");

  const monthly = await repository.getDashboard({
    from: "2026-04-04",
    to: "2026-04-05",
    interval: "monthly",
  });
  assert.equal(monthly.timeline.length, 1);
  assert.equal(monthly.timeline[0].period, "2026-04");
});

test("stores keyed anonymous hashes and aggregates TiDB query results", async () => {
  const statements = [];
  const database = {
    async execute(sql, parameters) {
      statements.push({ sql, parameters });
      if (sql.includes("COUNT(DISTINCT session_hash) AS total_visitors")) {
        return [[{ total_visitors: "2", unique_visitors: "1", page_views: "3" }], []];
      }
      if (sql.includes("GROUP BY period")) {
        return [[{ period: "2026-04-04", visitors: "2", unique_visitors: "1", page_views: "3" }], []];
      }
      if (sql.includes("GROUP BY page_path")) {
        return [[{ path: "/", title: "Home", page_views: "3", unique_visitors: "1" }], []];
      }
      if (sql.includes("GROUP BY destination_type")) {
        return [[{ type: "destination", id: "lake-tour", page_views: "2", unique_visitors: "1" }], []];
      }
      if (sql.includes("GROUP BY source")) {
        return [[{ source: "Direct", page_views: "3", visitors: "2" }], []];
      }
      if (sql.includes("GROUP BY device_category")) {
        return [[{ device: "desktop", page_views: "3", visitors: "2" }], []];
      }
      return [{ affectedRows: 1 }, []];
    },
  };
  const repository = createTiDBAnalyticsRepository(database, "analytics-secret-that-is-long-enough");
  await repository.recordPageView(event({ pagePath: "/" }));
  const insert = statements[0];
  assert.notEqual(insert.parameters[1], visitorId);
  assert.match(insert.parameters[1], /^[\da-f]{64}$/);
  assert.match(insert.sql, /ON DUPLICATE KEY UPDATE event_id/);

  const dashboard = await repository.getDashboard({
    from: "2026-04-04",
    to: "2026-04-04",
    interval: "daily",
  });
  assert.deepEqual(dashboard.totals, { totalVisitors: 2, uniqueVisitors: 1, pageViews: 3 });
  assert.equal(dashboard.timeline[0].pageViews, 3);
  assert.equal(dashboard.popularPages[0].path, "/");
  assert.equal(statements.length, 7);
});
