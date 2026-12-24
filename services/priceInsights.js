const mongoose = require('mongoose');
const Posts = require('../models/post');
const { priceStats, escapeRegex } = require('../utils/marketInsights');
const {
    normalizeCategory,
    normalizeType,
    CATEGORY_TYPES,
} = require('../utils/searchNormalizer');

const MIN_SAMPLE = 5;
const MAX_SAMPLE = 1000;

const cleanString = (value, maxLength = 100) =>
    typeof value === 'string' ? value.trim().slice(0, maxLength) : '';

/**
 * Price insights over accepted listings with a positive price.
 * When the narrowest scope has fewer than MIN_SAMPLE listings the
 * scope is widened step by step (location dropped first, then
 * subcategory, then category) and `scope` reports what was used.
 */
const getPriceInsights = async ({
    category,
    subcategory,
    location,
    excludePostId,
} = {}) => {
    const rawCategory = cleanString(category, 60);
    const canonicalCategory =
        normalizeCategory(rawCategory) ||
        (CATEGORY_TYPES[rawCategory] ? rawCategory : rawCategory || null);

    const rawSubcategory = cleanString(subcategory, 60);
    const canonicalSubcategory = rawSubcategory
        ? (canonicalCategory &&
              normalizeType(rawSubcategory, canonicalCategory)) ||
          rawSubcategory
        : null;

    const cleanLocation = cleanString(location, 100) || null;

    const buildFilter = ({ useCategory, useSubcategory, useLocation }) => {
        const filter = { status: 'accepted', price: { $gt: 0 } };

        if (useCategory && canonicalCategory) {
            filter.category = canonicalCategory;
        }
        if (useSubcategory && canonicalSubcategory) {
            // Listings store the type in `type` and a free/derived value
            // in `subcategory`; accept either.
            filter.$or = [
                { subcategory: canonicalSubcategory },
                { type: canonicalSubcategory },
            ];
        }
        if (useLocation && cleanLocation) {
            filter.location = {
                $regex: escapeRegex(cleanLocation),
                $options: 'i',
            };
        }
        if (excludePostId && mongoose.isValidObjectId(excludePostId)) {
            filter._id = { $ne: excludePostId };
        }
        return filter;
    };

    const attempts = [];
    const hasCategory = Boolean(canonicalCategory);
    const hasSubcategory = Boolean(canonicalSubcategory);
    const hasLocation = Boolean(cleanLocation);

    if (hasCategory && hasSubcategory && hasLocation) {
        attempts.push({
            scope: 'category_subcategory_location',
            filter: buildFilter({
                useCategory: true,
                useSubcategory: true,
                useLocation: true,
            }),
        });
    }
    if (hasCategory && hasSubcategory) {
        attempts.push({
            scope: 'category_subcategory',
            filter: buildFilter({
                useCategory: true,
                useSubcategory: true,
                useLocation: false,
            }),
        });
    }
    if (hasCategory && hasLocation) {
        attempts.push({
            scope: 'category_location',
            filter: buildFilter({
                useCategory: true,
                useSubcategory: false,
                useLocation: true,
            }),
        });
    }
    if (hasCategory) {
        attempts.push({
            scope: 'category',
            filter: buildFilter({
                useCategory: true,
                useSubcategory: false,
                useLocation: false,
            }),
        });
    }
    if (!hasCategory && hasSubcategory && hasLocation) {
        attempts.push({
            scope: 'subcategory_location',
            filter: buildFilter({
                useCategory: false,
                useSubcategory: true,
                useLocation: true,
            }),
        });
    }
    if (!hasCategory && hasSubcategory) {
        attempts.push({
            scope: 'subcategory',
            filter: buildFilter({
                useCategory: false,
                useSubcategory: true,
                useLocation: false,
            }),
        });
    }
    if (!hasCategory && !hasSubcategory && hasLocation) {
        attempts.push({
            scope: 'location',
            filter: buildFilter({
                useCategory: false,
                useSubcategory: false,
                useLocation: true,
            }),
        });
    }
    attempts.push({
        scope: 'all',
        filter: buildFilter({
            useCategory: false,
            useSubcategory: false,
            useLocation: false,
        }),
    });

    let best = null;

    for (const attempt of attempts) {
        const posts = await Posts.find(attempt.filter)
            .select('price')
            .sort({ createdAt: -1 })
            .limit(MAX_SAMPLE)
            .lean();

        const stats = priceStats(posts.map((post) => post.price));
        const result = { ...stats, currency: 'ILS', scope: attempt.scope };

        if (!best || result.sampleCount > best.sampleCount) {
            best = result;
        }
        if (result.sampleCount >= MIN_SAMPLE) {
            return result;
        }
        // Last attempt ('all') is the widest possible scope.
        if (attempt.scope === 'all') {
            return best.sampleCount >= result.sampleCount ? best : result;
        }
    }

    return best;
};

module.exports = { getPriceInsights, MIN_SAMPLE };
