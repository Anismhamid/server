// Single source of truth for paid promotion plans.
// Price (ILS) and duration are decided by the server only; the client
// may request a start date but never the price or the end date.
const PROMOTION_PLANS = {
    highlight: { price: 10, days: 7 },
    top: { price: 25, days: 7 },
    homepage: { price: 50, days: 7 },
};

const DAY_MS = 24 * 60 * 60 * 1000;

module.exports = { PROMOTION_PLANS, DAY_MS };
