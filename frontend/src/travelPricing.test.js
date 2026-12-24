import assert from "node:assert/strict";
import test from "node:test";
import {
  applyPriceDiscount,
  formatGroupPrice,
  getDiscountPercent,
  getGroupPriceAmount,
  getTripTypePriceAmount,
} from "./travelPricing.js";

test("uses each configured group and trip-type discount independently", () => {
  const trip = {
    groupPrices: { "1": 18999, "2": 19000, "3": null },
    groupPriceDiscounts: { "1": 10, "2": 0, "3": 20 },
    tripTypePrices: { office: 10000 },
    tripTypePriceDiscounts: { office: 20 },
  };

  assert.equal(getDiscountPercent(trip, "group", "1"), 10);
  assert.equal(getDiscountPercent(trip, "group", "2"), 0);
  assert.equal(getDiscountPercent(trip, "group", "3"), 20);
  assert.equal(getDiscountPercent(trip, "tripType", "office"), 20);
  assert.equal(getDiscountPercent(trip, "tripType", "family"), 0);
});

test("discounts whole-group totals before calculating a per-person price", () => {
  const discountedTotal = applyPriceDiscount(19000, getDiscountPercent(
    { groupPriceDiscounts: { "2": 10 } },
    "group",
    "2",
  ));

  assert.equal(discountedTotal, 17100);
  assert.equal(discountedTotal / 2, 8550);
  assert.equal(applyPriceDiscount(18999, 10), 17099);
});

test("keeps unset prices on request and handles no-discount and full-discount values", () => {
  const trip = {
    price: "₹18,999",
    groupPrices: { "2": null },
    tripTypePrices: { office: "₹10,000" },
  };

  assert.equal(getGroupPriceAmount(trip, "1"), 18999);
  assert.equal(getGroupPriceAmount(trip, "2"), null);
  assert.equal(getTripTypePriceAmount(trip, "office"), 10000);
  assert.equal(formatGroupPrice(getGroupPriceAmount(trip, "2")), "Price on request");
  assert.equal(applyPriceDiscount(18999, 0), 18999);
  assert.equal(applyPriceDiscount(18999, 100), 0);
  assert.equal(applyPriceDiscount(null, 10), null);
});
