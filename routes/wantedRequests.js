const express = require('express');
const mongoose = require('mongoose');
const { rateLimit } = require('express-rate-limit');

const auth = require('../middlewares/auth');
const {
    requirePermission,
    requireRole,
} = require('../middlewares/userPermissions');
const WantedRequest = require('../models/WantedRequest');
const { escapeRegex } = require('../utils/marketInsights');
const {
    normalizeCategory,
    normalizeType,
    CATEGORY_TYPES,
} = require('../utils/searchNormalizer');

const router = express.Router();

const OWNER_POPULATE = { path: 'owner', select: '_id name slug image' };
const MAX_BUDGET = 10000000;

const createLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 20,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) => String(req.payload?._id || 'anonymous'),
    message: {
        success: false,
        code: 'RATE_LIMITED',
        message: 'Too many wanted requests, please try again later',
    },
});

const writeLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 60,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) => String(req.payload?._id || 'anonymous'),
    message: {
        success: false,
        code: 'RATE_LIMITED',
        message: 'Too many requests, please try again later',
    },
});

const parsePagination = (query) => {
    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const requested = parseInt(query.limit, 10) || 20;
    const limit = Math.min(50, Math.max(1, requested));
    return { page, limit, skip: (page - 1) * limit };
};

const paginatedResponse = (res, items, total, page, limit) =>
    res.json({
        success: true,
        items,
        wantedRequests: items,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        hasMore: page * limit < total,
    });

const canonicalCategory = (value) => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    return (
        normalizeCategory(trimmed) ||
        (CATEGORY_TYPES[trimmed] ? trimmed : null)
    );
};

/**
 * Validate + normalize a create/update payload.
 * Returns { errors, data } where data only contains editable fields.
 */
const validatePayload = (body, { partial = false } = {}) => {
    const errors = [];
    const data = {};
    const source = body && typeof body === 'object' ? body : {};
    const has = (field) =>
        Object.prototype.hasOwnProperty.call(source, field);

    if (!partial || has('title')) {
        const title = typeof source.title === 'string' ? source.title.trim() : '';
        if (title.length < 3 || title.length > 120) {
            errors.push('title must be between 3 and 120 characters');
        } else {
            data.title = title;
        }
    }

    if (has('description')) {
        if (typeof source.description !== 'string') {
            errors.push('description must be a string');
        } else if (source.description.trim().length > 1000) {
            errors.push('description must be at most 1000 characters');
        } else {
            data.description = source.description.trim();
        }
    }

    if (!partial || has('category')) {
        const category = canonicalCategory(source.category);
        if (!category) {
            errors.push('category must be a known Safqa category');
        } else {
            data.category = category;
        }
    }

    if (has('subcategory')) {
        if (typeof source.subcategory !== 'string') {
            errors.push('subcategory must be a string');
        } else {
            data.subcategory = source.subcategory.trim();
        }
    }

    if (!partial || has('location')) {
        const location =
            typeof source.location === 'string' ? source.location.trim() : '';
        if (location.length < 2 || location.length > 100) {
            errors.push('location must be between 2 and 100 characters');
        } else {
            data.location = location;
        }
    }

    for (const field of ['budgetMin', 'budgetMax']) {
        if (has(field)) {
            if (source[field] === null || source[field] === '') {
                data[field] = null;
            } else {
                const value = Number(source[field]);
                if (!Number.isFinite(value) || value < 0 || value > MAX_BUDGET) {
                    errors.push(
                        `${field} must be a number between 0 and ${MAX_BUDGET}`,
                    );
                } else {
                    data[field] = value;
                }
            }
        }
    }

    if (has('status')) {
        if (!['open', 'closed'].includes(source.status)) {
            errors.push("status must be 'open' or 'closed'");
        } else {
            data.status = source.status;
        }
    }

    return { errors, data };
};

/** Cross-field checks that need the effective (merged) document. */
const validateMerged = (doc) => {
    const errors = [];

    if (
        doc.budgetMin != null &&
        doc.budgetMax != null &&
        doc.budgetMin > doc.budgetMax
    ) {
        errors.push('budgetMin cannot exceed budgetMax');
    }

    if (doc.subcategory) {
        const normalized = normalizeType(doc.subcategory, doc.category);
        if (!normalized) {
            errors.push('subcategory is not valid for this category');
        } else {
            doc.subcategory = normalized;
        }
    }

    return errors;
};

const buildListFilter = (query, { defaultStatus = 'open' } = {}) => {
    const filter = {};
    const errors = [];

    if (query.status !== undefined && query.status !== 'all') {
        if (!['open', 'closed'].includes(query.status)) {
            errors.push("status must be 'open', 'closed' or 'all'");
        } else {
            filter.status = query.status;
        }
    } else if (query.status === undefined && defaultStatus) {
        filter.status = defaultStatus;
    }

    if (typeof query.category === 'string' && query.category.trim()) {
        const category = canonicalCategory(query.category);
        filter.category = category || query.category.trim().slice(0, 60);
    }

    if (typeof query.location === 'string' && query.location.trim()) {
        filter.location = {
            $regex: escapeRegex(query.location.trim().slice(0, 100)),
            $options: 'i',
        };
    }

    if (typeof query.q === 'string' && query.q.trim()) {
        // Keep the user's original spelling for the DB regex; every
        // token must match somewhere (AND semantics).
        const tokens = query.q.trim().split(/\s+/).filter(Boolean).slice(0, 8);
        if (tokens.length) {
            filter.$and = tokens.map((token) => {
                const pattern = { $regex: escapeRegex(token), $options: 'i' };
                return {
                    $or: [
                        { title: pattern },
                        { description: pattern },
                        { category: pattern },
                        { subcategory: pattern },
                        { location: pattern },
                    ],
                };
            });
        }
    }

    return { filter, errors };
};

const listRequests = async (req, res, { baseFilter = {}, defaultStatus }) => {
    const { filter, errors } = buildListFilter(req.query, { defaultStatus });
    if (errors.length) {
        return res.status(400).json({
            success: false,
            code: 'VALIDATION_ERROR',
            message: 'Invalid filters',
            errors,
        });
    }

    const { page, limit, skip } = parsePagination(req.query);
    const query = { ...filter, ...baseFilter };

    const [items, total] = await Promise.all([
        WantedRequest.find(query)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate(OWNER_POPULATE)
            .lean(),
        WantedRequest.countDocuments(query),
    ]);

    return paginatedResponse(res, items, total, page, limit);
};

const isOwnerOrStaff = (req, doc) => {
    if (String(doc.owner?._id || doc.owner) === String(req.payload._id)) {
        return true;
    }
    const role = req.currentUser?.role;
    return role === 'Admin' || role === 'Moderator';
};

// ============================================================
// GET /api/wanted-requests — public, open by default
// ============================================================
router.get('/', async (req, res) => {
    try {
        return await listRequests(req, res, { defaultStatus: 'open' });
    } catch (error) {
        console.error('[wanted-requests] list:', error);
        return res.status(500).json({
            success: false,
            message: 'Failed to load wanted requests',
        });
    }
});

// ============================================================
// GET /api/wanted-requests/mine
// ============================================================
router.get(
    '/mine',
    auth,
    requirePermission('canUseAccount'),
    async (req, res) => {
        try {
            return await listRequests(req, res, {
                baseFilter: { owner: req.payload._id },
                defaultStatus: null,
            });
        } catch (error) {
            console.error('[wanted-requests] mine:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to load your wanted requests',
            });
        }
    },
);

// ============================================================
// GET /api/wanted-requests/admin/all — Admin / Moderator
// ============================================================
router.get(
    '/admin/all',
    auth,
    requireRole('Admin', 'Moderator'),
    async (req, res) => {
        try {
            return await listRequests(req, res, { defaultStatus: null });
        } catch (error) {
            console.error('[wanted-requests] admin list:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to load wanted requests',
            });
        }
    },
);

// ============================================================
// POST /api/wanted-requests
// ============================================================
router.post(
    '/',
    auth,
    requirePermission('canUseAccount'),
    createLimiter,
    async (req, res) => {
        try {
            const { errors, data } = validatePayload(req.body);
            const merged = {
                description: '',
                subcategory: '',
                budgetMin: null,
                budgetMax: null,
                status: 'open',
                ...data,
            };
            errors.push(...validateMerged(merged));

            if (errors.length) {
                return res.status(400).json({
                    success: false,
                    code: 'VALIDATION_ERROR',
                    message: 'Invalid wanted request',
                    errors,
                });
            }

            const created = await WantedRequest.create({
                ...merged,
                owner: req.payload._id,
            });
            await created.populate(OWNER_POPULATE);

            return res.status(201).json({
                success: true,
                wantedRequest: created,
                item: created,
            });
        } catch (error) {
            console.error('[wanted-requests] create:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to create wanted request',
            });
        }
    },
);

// ============================================================
// PATCH /api/wanted-requests/:id — owner or Admin/Moderator
// ============================================================
router.patch(
    '/:id',
    auth,
    requirePermission('canUseAccount'),
    writeLimiter,
    async (req, res) => {
        try {
            if (!mongoose.isValidObjectId(req.params.id)) {
                return res.status(400).json({
                    success: false,
                    code: 'INVALID_ID',
                    message: 'Invalid wanted request ID',
                });
            }

            const doc = await WantedRequest.findById(req.params.id);
            if (!doc) {
                return res.status(404).json({
                    success: false,
                    code: 'NOT_FOUND',
                    message: 'Wanted request not found',
                });
            }
            if (!isOwnerOrStaff(req, doc)) {
                return res.status(403).json({
                    success: false,
                    code: 'FORBIDDEN',
                    message: 'You can only edit your own wanted requests',
                });
            }

            const { errors, data } = validatePayload(req.body, {
                partial: true,
            });
            if (!Object.keys(data).length && !errors.length) {
                errors.push('No valid fields provided');
            }

            const merged = {
                category: doc.category,
                subcategory: doc.subcategory,
                budgetMin: doc.budgetMin,
                budgetMax: doc.budgetMax,
                ...data,
            };
            errors.push(...validateMerged(merged));

            if (errors.length) {
                return res.status(400).json({
                    success: false,
                    code: 'VALIDATION_ERROR',
                    message: 'Invalid wanted request',
                    errors,
                });
            }

            Object.assign(doc, data, { subcategory: merged.subcategory });
            await doc.save();
            await doc.populate(OWNER_POPULATE);

            return res.json({
                success: true,
                wantedRequest: doc,
                item: doc,
            });
        } catch (error) {
            console.error('[wanted-requests] update:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to update wanted request',
            });
        }
    },
);

// ============================================================
// DELETE /api/wanted-requests/:id — owner or Admin/Moderator
// ============================================================
router.delete(
    '/:id',
    auth,
    requirePermission('canUseAccount'),
    writeLimiter,
    async (req, res) => {
        try {
            if (!mongoose.isValidObjectId(req.params.id)) {
                return res.status(400).json({
                    success: false,
                    code: 'INVALID_ID',
                    message: 'Invalid wanted request ID',
                });
            }

            const doc = await WantedRequest.findById(req.params.id);
            if (!doc) {
                return res.status(404).json({
                    success: false,
                    code: 'NOT_FOUND',
                    message: 'Wanted request not found',
                });
            }
            if (!isOwnerOrStaff(req, doc)) {
                return res.status(403).json({
                    success: false,
                    code: 'FORBIDDEN',
                    message: 'You can only delete your own wanted requests',
                });
            }

            await doc.deleteOne();

            return res.json({
                success: true,
                message: 'Wanted request deleted successfully',
            });
        } catch (error) {
            console.error('[wanted-requests] delete:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to delete wanted request',
            });
        }
    },
);

module.exports = router;
