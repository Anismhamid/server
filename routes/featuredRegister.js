// routes/featuredRegister.js

const express = require('express');
const router = express.Router();
const Stripe = require('stripe');

const mongoose = require('mongoose');
const FeaturedAd = require('../models/FeaturedAd');
const Posts = require('../models/post');
const auth = require('../middlewares/auth');
const { PROMOTION_PLANS, DAY_MS } = require('../config/promotionPlans');

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// دالة مساعدة لجلب الإعلانات وترتيبها حسب الأولوية
const getAdsByPriority = async (typeFilter, categoryFilter = null) => {
    const ads = await FeaturedAd.find({
        ...(typeFilter && { type: typeFilter }),
        isActive: true,
        startDate: { $lte: new Date() },
        endDate: { $gte: new Date() },
    }).populate({
        path: 'listingId',
        select: 'product_name category location price image seller sale discount in_stock brand status',
    });

    const priority = { homepage: 3, top: 2, highlight: 1 };

    return ads
        .filter((ad) => {
            if (!ad.listingId) return false;

            // Never promote a listing that is not publicly buyable.
            if (
                ad.listingId.status !== 'accepted' ||
                ad.listingId.in_stock === false
            ) {
                return false;
            }

            // إذا حُددت فئة، نعرض المنتجات من هذه الفئة فقط
            if (categoryFilter) {
                return (
                    String(ad.listingId.category || '').trim().toLowerCase() ===
                    String(categoryFilter).trim().toLowerCase()
                );
            }

            return true;
        })
        .sort((a, b) => {
            const priorityDiff =
                (priority[b.type] || 0) - (priority[a.type] || 0);

            if (priorityDiff !== 0) return priorityDiff;

            return new Date(b.createdAt) - new Date(a.createdAt);
        });
};


// When no paid promotion is active, fall back to the newest approved
// listings so the homepage picks section is never empty. Marked
// isFallback so clients never present them as paid promotions.
const fallbackAds = async () => {
    const posts = await Posts.find({
        status: 'accepted',
        in_stock: { $ne: false },
    })
        .select(
            'product_name category location price image seller sale discount in_stock brand status',
        )
        .sort({ createdAt: -1 })
        .limit(12)
        .lean();
    return posts.map((post) => ({
        _id: `fallback-${post._id}`,
        listingId: post,
        type: 'homepage',
        isActive: true,
        isFallback: true,
    }));
};

// buy promotion
router.post('/buy', auth, async (req, res) => {
    try {
        console.log('=== BUY ROUTE ===');

        // Extract user ID (your existing code)
        let userId = null;
        if (req.payload) {
            userId = req.payload._id || req.payload.id || req.payload.userId;
            if (userId && typeof userId === 'object' && userId.$oid) {
                userId = userId.$oid;
            }
            if (userId && userId.toString) {
                userId = userId.toString();
            }
        }

        if (!userId) {
            return res.status(401).json({ message: 'User not authenticated' });
        }

        // The client may request a start date only. Price, duration
        // and end date are decided by the server from the plan config;
        // any client-sent endDate is ignored.
        const { listingId, type, startDate } = req.body;

        const plan = PROMOTION_PLANS[type];
        if (!plan) {
            return res.status(400).json({ message: 'Invalid promotion type' });
        }

        if (!mongoose.isValidObjectId(listingId)) {
            return res.status(400).json({ message: 'Invalid listing id' });
        }

        const now = new Date();
        const start = startDate ? new Date(startDate) : now;
        if (
            Number.isNaN(start.getTime()) ||
            start.getTime() < now.getTime() - DAY_MS ||
            start.getTime() > now.getTime() + 30 * DAY_MS
        ) {
            return res.status(400).json({
                message: 'Start date must be within the next 30 days',
            });
        }
        const end = new Date(start.getTime() + plan.days * DAY_MS);

        // Validate
        const listing = await Posts.findById(listingId);
        if (!listing) {
            return res.status(404).json({ message: 'Listing not found' });
        }
        
        if (listing.seller.toString() !== userId) {
            return res.status(403).json({
                success: false,
                code: 'NOT_LISTING_OWNER',
                message: 'You can only promote your own listings',
            });
        }

        if (listing.status !== 'accepted') {
            return res.status(400).json({
                success: false,
                code: 'LISTING_NOT_ACCEPTED',
                message: 'Only approved listings can be promoted',
            });
        }

        // ✅ التحقق من عدم وجود إعلان نشط مسبقاً لنفس المنتج ونفس الباقة
        // يتداخل مع الفترة المطلوبة
        const existingAd = await FeaturedAd.findOne({
            userId: userId,
            listingId: listingId,
            type: type,
            isActive: true,
            startDate: { $lte: end },
            endDate: { $gte: start },
        });

        if (existingAd) {
            return res.status(400).json({
                message: 'لديك إعلان نشط بالفعل لهذه الباقة على هذا المنتج',
            });
        }

        // Create Stripe session
        const session = await stripe.checkout.sessions.create({
            payment_method_types: ['card'],
            mode: 'payment',
            success_url: `${process.env.CLIENT_URL}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: `${process.env.CLIENT_URL}/payment/cancel`,
            metadata: {
                userId: userId,
                listingId: listingId,
                type: type,
                startDate: start.toISOString(),
                endDate: end.toISOString(),
            },
            // THIS IS THE KEY FIX - metadata needs to be in payment_intent_data
            payment_intent_data: {
                metadata: {
                    userId: userId,
                    listingId: listingId,
                    type: type,
                    startDate: start.toISOString(),
                    endDate: end.toISOString(),
                },
            },
            line_items: [
                {
                    price_data: {
                        currency: 'ils',
                        product_data: {
                            name: `Featured Ad - ${type}`,
                            description: `Promote "${listing.product_name || listing.title}"`,
                        },
                        unit_amount: plan.price * 100,
                    },
                    quantity: 1,
                },
            ],
        });

        console.log('Session created:', session.id);

        res.json({
            url: session.url,
            sessionId: session.id,
        });
    } catch (err) {
        console.error('Payment error:', err);
        res.status(500).json({ message: 'Payment failed', error: err.message });
    }
});

// GET /api/featured-ads/me
router.get('/me', auth, async (req, res) => {
    const userId = req.payload._id;
    try {
        const ads = await FeaturedAd.find({ userId })
            .populate('listingId')
            .sort({ createdAt: -1 });
        const activeCounts = { homepage: 0, top: 0, highlight: 0 };
        ads.forEach((ad) => {
            if (ad.isActive) {
                activeCounts[ad.type.toLowerCase()]++;
            }
        });

        res.status(200).json({ ads, activeCounts });
    } catch (err) {
        console.error(err);
        res.status(500).send(err);
    }
});

// GET /api/featured-ads/homepage
router.get('/homepage', async (req, res) => {
    try {
        // في هذه الحالة نرجع إعلانات Homepage فقط، لكن يمكنك تعديلها لجلب الكل
        const ads = await getAdsByPriority('homepage');
        res.status(200).send(ads.length ? ads : await fallbackAds());
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// GET /api/featured-ads/highlight
router.get('/highlight', async (req, res) => {
    try {
        const ads = await getAdsByPriority('highlight');
        res.status(200).send(ads);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// GET /api/featured-ads/top
router.get('/top', async (req, res) => {
    try {
        const category = String(req.query.category || '').trim();

        // لا نعرض إعلانات عامة إذا لم تُحدد فئة البحث
        if (!category) {
            return res.status(200).json([]);
        }

        const ads = await getAdsByPriority('top', category);

        res.status(200).json(ads);
    } catch (err) {
        console.error('Error fetching top ads:', err);
        res.status(500).json({ message: 'Server error' });
    }
});

// ✅ دالة جديدة لجلب كل الإعلانات مرتبة من الأغلى للأرخص
// تستخدمها في الصفحة الرئيسية
router.get('/all', async (req, res) => {
    try {
        const ads = await getAdsByPriority(null);
        res.status(200).send(ads.length ? ads : await fallbackAds());
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// Delete /api/featured-ads/delete
router.delete(`/delete/:adId`, auth, async (req, res) => {
    const { adId } = req.params;
    try {
        const ad = await FeaturedAd.findOneAndDelete({
            _id: adId,
            userId: req.payload._id,
        });

        if (!ad) {
            return res.status(404).json({
                message: 'Ad not found or unauthorized',
            });
        }

        res.status(200).send('success');
    } catch (err) {
        console.error(err);
        res.status(500).send(err);
    }
});

router.get('/verify-session', auth, async (req, res) => {
    const { session_id } = req.query;
    if (!session_id) {
        return res.status(400).json({ error: 'Missing session_id' });
    }
    try {
        const session = await stripe.checkout.sessions.retrieve(session_id);

        // Only the buyer may inspect their checkout session, and the
        // payer's email is not returned at all.
        if (session.metadata?.userId !== req.payload._id.toString()) {
            return res.status(404).json({ error: 'Invalid session' });
        }

        res.json({
            payment_status: session.payment_status,
            amount_total: session.amount_total,
        });
    } catch (err) {
        res.status(500).json({ error: 'Invalid session' });
    }
});

module.exports = router;
