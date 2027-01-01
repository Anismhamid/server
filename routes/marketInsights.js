const express = require('express');
const mongoose = require('mongoose');

const Posts = require('../models/post');
const User = require('../models/User');
const Message = require('../models/Message');
const { getPriceInsights } = require('../services/priceInsights');
const {
    CITY_COORDINATES,
    findCity,
    haversineKm,
    responseStats,
    computeTrust,
    sanitizePost,
    round2,
} = require('../utils/marketInsights');
const {
    normalizeCategory,
    CATEGORY_TYPES,
} = require('../utils/searchNormalizer');

const router = express.Router();

const DEFAULT_CENTER = 'أم الفحم';
const MESSAGE_SAMPLE_LIMIT = 500;
const NEARBY_CANDIDATE_LIMIT = 500;

const parseBoundedInt = (value, fallback, min, max) => {
    const parsed = parseInt(value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
};

// ============================================================
// GET /api/market-insights/price?category=&subcategory=&location=&excludePostId=
// ============================================================
router.get('/price', async (req, res) => {
    try {
        const { category, subcategory, location, excludePostId } = req.query;

        if (
            excludePostId !== undefined &&
            !mongoose.isValidObjectId(String(excludePostId))
        ) {
            return res.status(400).json({
                success: false,
                code: 'INVALID_POST_ID',
                message: 'Invalid excludePostId',
            });
        }

        const insights = await getPriceInsights({
            category: typeof category === 'string' ? category : '',
            subcategory: typeof subcategory === 'string' ? subcategory : '',
            location: typeof location === 'string' ? location : '',
            excludePostId,
        });

        return res.json({ success: true, ...insights });
    } catch (error) {
        console.error('[market-insights] price:', error);
        return res.status(500).json({
            success: false,
            message: 'Failed to load price insights',
        });
    }
});

// ============================================================
// GET /api/market-insights/nearby/cities
// The only cities the nearby map can centre on (approximate city
// centres). The client city picker must offer exactly these, not
// every city in the DB (picking an unknown one used to error).
// ============================================================
router.get('/nearby/cities', (req, res) => {
    return res.json({
        success: true,
        cities: CITY_COORDINATES.map((city) => ({
            name: city.name,
            lat: city.lat,
            lng: city.lng,
        })),
    });
});

// ============================================================
// GET /api/market-insights/nearby?category=&location=&radiusKm=&limit=
// Distances use approximate city centres only; no private addresses.
// ============================================================
router.get('/nearby', async (req, res) => {
    try {
        const locationParam =
            typeof req.query.location === 'string' && req.query.location.trim()
                ? req.query.location.trim().slice(0, 100)
                : DEFAULT_CENTER;

        const centerCity = findCity(locationParam);
        if (!centerCity) {
            return res.status(400).json({
                success: false,
                code: 'UNKNOWN_LOCATION',
                message:
                    'Unknown location. Try a city name in Arabic, Hebrew or English, e.g. أم الفحم.',
            });
        }

        let radiusKm = 15;
        if (req.query.radiusKm !== undefined) {
            radiusKm = Number(req.query.radiusKm);
            if (!Number.isFinite(radiusKm) || radiusKm <= 0) {
                return res.status(400).json({
                    success: false,
                    code: 'INVALID_RADIUS',
                    message: 'radiusKm must be a positive number',
                });
            }
            radiusKm = Math.min(radiusKm, 100);
        }

        const limit = parseBoundedInt(req.query.limit, 20, 1, 50);

        const filter = { status: 'accepted', in_stock: true };

        const rawCategory =
            typeof req.query.category === 'string'
                ? req.query.category.trim().slice(0, 60)
                : '';
        if (rawCategory) {
            const canonical =
                normalizeCategory(rawCategory) ||
                (CATEGORY_TYPES[rawCategory] ? rawCategory : null);
            if (canonical) {
                filter.category = canonical;
            } else {
                filter.$or = [
                    { category: rawCategory },
                    { subcategory: rawCategory },
                    { type: rawCategory },
                ];
            }
        }

        const candidates = await Posts.find(filter)
            .sort({ createdAt: -1 })
            .limit(NEARBY_CANDIDATE_LIMIT)
            .populate({ path: 'seller', select: '_id name slug image' })
            .lean();

        const items = [];
        // Listings whose city is outside the known list must not
        // vanish silently: they are returned separately so the
        // client can show them with an explanation.
        const unknownItems = [];
        for (const post of candidates) {
            const city = findCity(post.location);
            if (!city) {
                unknownItems.push({
                    ...sanitizePost(post),
                    city: post.location || null,
                    coordinates: null,
                    distanceKm: null,
                    unknownLocation: true,
                });
                continue;
            }

            const distanceKm = haversineKm(centerCity, city);
            if (distanceKm > radiusKm) continue;

            items.push({
                ...sanitizePost(post),
                city: city.name,
                coordinates: {
                    lat: city.lat,
                    lng: city.lng,
                    approximate: true,
                },
                distanceKm: round2(distanceKm),
                _createdAtMs: new Date(post.createdAt).getTime() || 0,
            });
        }

        items.sort(
            (a, b) =>
                a.distanceKm - b.distanceKm ||
                b._createdAtMs - a._createdAtMs,
        );

        const page = items.slice(0, limit).map((item) => {
            const { _createdAtMs, ...rest } = item;
            return rest;
        });

        return res.json({
            success: true,
            center: {
                name: centerCity.name,
                lat: centerCity.lat,
                lng: centerCity.lng,
                approximate: true,
            },
            items: page,
            unknownItems: unknownItems.slice(0, limit),
            unknownCount: unknownItems.length,
        });
    } catch (error) {
        console.error('[market-insights] nearby:', error);
        return res.status(500).json({
            success: false,
            message: 'Failed to load nearby listings',
        });
    }
});

// ============================================================
// GET /api/market-insights/trust/:identifier  (user id or slug)
// Reputation/activity signal only — not identity verification.
// Never exposes email or phone.
// ============================================================
router.get('/trust/:identifier', async (req, res) => {
    try {
        const identifier = String(req.params.identifier || '')
            .trim()
            .slice(0, 100);
        if (!identifier) {
            return res.status(400).json({
                success: false,
                code: 'INVALID_IDENTIFIER',
                message: 'Identifier is required',
            });
        }

        let user = null;
        if (mongoose.isValidObjectId(identifier)) {
            user = await User.findById(identifier)
                .select('_id createdAt accountStatus')
                .lean();
        }
        if (!user) {
            user = await User.findOne({ slug: identifier })
                .select('_id createdAt accountStatus')
                .lean();
        }
        if (!user || user.accountStatus === 'disabled') {
            return res.status(404).json({
                success: false,
                code: 'USER_NOT_FOUND',
                message: 'User not found',
            });
        }

        const [listingCounts, ratingAgg, messages] = await Promise.all([
            Posts.aggregate([
                {
                    $match: {
                        seller: user._id,
                        status: { $in: ['accepted', 'sold'] },
                    },
                },
                {
                    $group: {
                        _id: null,
                        totalListings: { $sum: 1 },
                        activeListings: {
                            $sum: {
                                $cond: [
                                    {
                                        $and: [
                                            { $eq: ['$status', 'accepted'] },
                                            { $eq: ['$in_stock', true] },
                                        ],
                                    },
                                    1,
                                    0,
                                ],
                            },
                        },
                        soldListings: {
                            $sum: {
                                $cond: [{ $eq: ['$status', 'sold'] }, 1, 0],
                            },
                        },
                    },
                },
            ]),
            Posts.aggregate([
                {
                    $match: {
                        seller: user._id,
                        status: { $in: ['accepted', 'sold'] },
                    },
                },
                { $unwind: '$reviews' },
                { $match: { 'reviews.rating': { $gt: 0, $lte: 5 } } },
                {
                    $group: {
                        _id: null,
                        ratingAverage: { $avg: '$reviews.rating' },
                        ratingCount: { $sum: 1 },
                    },
                },
            ]),
            Message.find({ $or: [{ to: user._id }, { from: user._id }] })
                .select('from to roomId createdAt')
                .sort({ createdAt: -1 })
                .limit(MESSAGE_SAMPLE_LIMIT)
                .lean(),
        ]);

        const counts = listingCounts[0] || {
            totalListings: 0,
            activeListings: 0,
            soldListings: 0,
        };
        const ratings = ratingAgg[0] || {
            ratingAverage: null,
            ratingCount: 0,
        };

        const memberSince = user.createdAt
            ? new Date(user.createdAt)
            : new Date();
        const accountAgeDays = Math.max(
            0,
            Math.floor((Date.now() - memberSince.getTime()) / 86400000),
        );

        const response = responseStats(messages, user._id);
        const ratingAverage =
            ratings.ratingCount > 0 ? round2(ratings.ratingAverage) : null;

        const { score, level, isTrusted, reasons } = computeTrust({
            ratingAverage,
            ratingCount: ratings.ratingCount,
            activeListings: counts.activeListings,
            soldListings: counts.soldListings,
            totalListings: counts.totalListings,
            accountAgeDays,
            responseRate: response.responseRate,
            medianResponseMinutes: response.medianResponseMinutes,
            responseSampleCount: response.responseSampleCount,
        });

        return res.json({
            success: true,
            trust: {
                score,
                level,
                isTrusted,
                ratingAverage,
                ratingCount: ratings.ratingCount,
                activeListings: counts.activeListings,
                soldListings: counts.soldListings,
                totalListings: counts.totalListings,
                memberSince: memberSince.toISOString(),
                accountAgeDays,
                responseRate: response.responseRate,
                medianResponseMinutes: response.medianResponseMinutes,
                responseSampleCount: response.responseSampleCount,
                reasons,
            },
        });
    } catch (error) {
        console.error('[market-insights] trust:', error);
        return res.status(500).json({
            success: false,
            message: 'Failed to load trust insights',
        });
    }
});

module.exports = router;
