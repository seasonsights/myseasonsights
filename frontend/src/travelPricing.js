export function getGroupPriceAmount(tour, groupSize) {
  const prices = tour.groupPrices;
  const value = prices && Object.prototype.hasOwnProperty.call(prices, groupSize)
    ? prices[groupSize]
    : groupSize === "1"
      ? tour.price
      : null;
  const amount = Number(String(value ?? "").replace(/\D/g, ""));
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}

export function formatGroupPrice(amount) {
  return amount === null
    ? "Price on request"
    : `₹${new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 }).format(amount)}`;
}

export function getDiscountPercent(tour, priceType, priceKey) {
  const discountMap = priceType === "tripType"
    ? tour.tripTypePriceDiscounts
    : tour.groupPriceDiscounts;
  const percent = Number(discountMap?.[priceKey] ?? 0);
  return Number.isInteger(percent) && percent >= 0 && percent <= 100 && percent % 10 === 0
    ? percent
    : 0;
}

export function applyPriceDiscount(amount, percent) {
  return amount === null ? null : Math.round((amount * (100 - percent)) / 100);
}

export function getTripTypePriceAmount(tour, tripType) {
  const value = tour.tripTypePrices?.[tripType];
  const amount = Number(String(value ?? "").replace(/\D/g, ""));
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}
