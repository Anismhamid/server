const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { aiSearch } = require('../controllers/aiController');
const auth = require('../middlewares/auth');
const { requirePermission } = require('../middlewares/userPermissions');
const {
    suggestListing,
    SuggestionError,
} = require('../services/listingSuggestionService');

const router = express.Router();

router.post('/search', aiSearch);

const listingSuggestionLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) => String(req.payload?._id || 'anonymous'),
    message: {
        success: false,
        code: 'RATE_LIMITED',
        message: 'Too many AI suggestion requests, please try again later',
    },
});

// POST /api/ai/listing-suggestion
router.post(
    '/listing-suggestion',
    auth,
    requirePermission('canUseAccount'),
    listingSuggestionLimiter,
    async (req, res) => {
        try {
            const { imageUrl, imageName, hint, language } = req.body || {};

            if (
                language !== undefined &&
                !['ar', 'he', 'en'].includes(language)
            ) {
                return res.status(400).json({
                    success: false,
                    code: 'VALIDATION_ERROR',
                    message: "language must be 'ar', 'he' or 'en'",
                });
            }

            const suggestion = await suggestListing({
                imageUrl,
                imageName,
                hint,
                language,
            });

            return res.json({ success: true, suggestion });
        } catch (error) {
            if (error instanceof SuggestionError) {
                return res.status(error.status).json({
                    success: false,
                    code: error.code,
                    message: error.message,
                });
            }
            console.error('[ai] listing-suggestion:', error);
            return res.status(503).json({
                success: false,
                code: 'AI_UNAVAILABLE',
                message:
                    'AI listing suggestion is unavailable right now. Fill the listing manually.',
            });
        }
    },
);

module.exports = router;
