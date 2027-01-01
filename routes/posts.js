const cloudinary = require('../config/cloudinary');
const mongoose = require('mongoose');

const express = require('express');

const router = express.Router();
const Posts = require('../models/post');
const Users = require('../models/User');
const auth = require('../middlewares/auth');
const { writeLimiter } = require('../middlewares/rateLimiter');
const optionalAuth = require('../middlewares/optionalAuth');
const { getPostSchema } = require('../schema/postsSchema');
const {
    requirePermission,
    requireRole,
    requireActiveAccount
} = require('../middlewares/userPermissions');
const { invalidateSitemapCache } = require('../routes/sitemap');
const Block = require('../models/Block');
const { notifyUser } = require('../services/notify');
const { notifyAdminsAndModerators } = require('../services/adminNotification');
const { matchSavedSearches } = require('../services/matchSavedSearches');
const { findCity } = require('../utils/marketInsights');

// Real-estate listings carry a GeoJSON point for map search. The
// client sends only the listing city (`location`), so derive the
// approximate city-centre point here; an unknown city leaves the
// point unset instead of failing the whole publish.
const deriveGeoLocation = (category, data) => {
    if (category !== 'RealEstate') return data;
    const coords = data.geoLocation?.coordinates;
    if (Array.isArray(coords) && coords.length === 2) return data;
    const city = findCity(data.location);
    if (city) {
        data.geoLocation = {
            type: 'Point',
            coordinates: [city.lng, city.lat],
        };
    } else {
        delete data.geoLocation;
    }
    return data;
};

// ============================================
// Block check
// ============================================

const isBlockedBetweenUsers = async (userA, userB) => {
    if (!userA || !userB) return false;

    const block = await Block.exists({
        $or: [
            {
                blockerId: userA,
                blockedId: userB,
            },
            {
                blockerId: userB,
                blockedId: userA,
            },
        ],
        $and: [
            {
                $or: [
                    { isPermanent: true },
                    { expiresAt: null },
                    { expiresAt: { $gt: new Date() } },
                ],
            },
        ],
    });

    return Boolean(block);
};

// ============================================
// GET ALL ACCEPTED POSTS (PAGINATED)
// ============================================

router.get('/', async (req, res) => {
    try {
        // --------------------------------------------
        // Pagination
        // --------------------------------------------

        const page = Math.max(1, parseInt(req.query.page, 10) || 1);

        const requestedLimit = parseInt(req.query.limit, 10) || 20;

        const limit = Math.min(Math.max(requestedLimit, 1), 50);

        const skip = (page - 1) * limit;

        // --------------------------------------------
        // Query
        // --------------------------------------------

        // Clear expired promotions so frame/badge/priority end
        // with the paid period even if the cron has not run.
        await Posts.updateMany(
            { promotionUntil: { $lt: new Date() }, $or: [{ featured: true }, { promotionPriority: { $gt: 0 } }] },
            { $set: { featured: false, promotionPriority: 0, promotionUntil: null } },
        );

        const posts = await Posts.find({
            status: 'accepted',
        })
            .sort({ promotionPriority: -1, createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(limit + 1)
            .populate({
                path: 'seller',
                select: 'name image slug _id',
            })
            .lean();

        // --------------------------------------------
        // Check if more posts exist
        // --------------------------------------------

        const hasMore = posts.length > limit;

        if (hasMore) {
            posts.pop();
        }

        // --------------------------------------------
        // Response headers
        // --------------------------------------------

        res.set('X-Page', String(page));
        res.set('X-Limit', String(limit));
        res.set('X-Has-More', String(hasMore));

        // --------------------------------------------
        // Response
        // --------------------------------------------

        return res.status(200).json(posts);
    } catch (error) {
        console.error('Error fetching posts:', error);

        return res.status(500).json({
            success: false,
            message: 'Failed to fetch posts',
        });
    }
});

router.get('/related-posts/:category', async (req, res) => {
    try {
        const { category } = req.params;
        const { excludeId, limit = 4 } = req.query;

        const categoryFormatted =
            category.charAt(0).toUpperCase() + category.slice(1);

        let currentPost = null;

        if (excludeId) {
            currentPost = await Posts.findById(excludeId);
        }

        // Public endpoint: only approved listings are related candidates.
        const matchStage = {
            category: categoryFormatted,
            status: 'accepted',
        };

        if (excludeId) {
            matchStage._id = {
                $ne: new mongoose.Types.ObjectId(excludeId),
            };
        }

        const pipeline = [
            { $match: matchStage },

            // 🧠 add score
            {
                $addFields: {
                    score: {
                        $add: [
                            // brand match
                            currentPost
                                ? {
                                      $cond: [
                                          {
                                              $eq: [
                                                  '$brand',
                                                  currentPost.brand,
                                              ],
                                          },
                                          5,
                                          0,
                                      ],
                                  }
                                : 0,

                            // type match
                            currentPost
                                ? {
                                      $cond: [
                                          {
                                              $eq: ['$type', currentPost.type],
                                          },
                                          3,
                                          0,
                                      ],
                                  }
                                : 0,

                            // subcategory match
                            currentPost
                                ? {
                                      $cond: [
                                          {
                                              $eq: [
                                                  '$subcategory',
                                                  currentPost.subcategory,
                                              ],
                                          },
                                          2,
                                          0,
                                      ],
                                  }
                                : 0,

                            // price similarity
                            currentPost
                                ? {
                                      $cond: [
                                          {
                                              $and: [
                                                  {
                                                      $gte: [
                                                          '$price',
                                                          currentPost.price *
                                                              0.7,
                                                      ],
                                                  },
                                                  {
                                                      $lte: [
                                                          '$price',
                                                          currentPost.price *
                                                              1.3,
                                                      ],
                                                  },
                                              ],
                                          },
                                          2,
                                          0,
                                      ],
                                  }
                                : 0,

                            // 🎲 randomness
                            { $rand: {} },
                        ],
                    },
                },
            },

            { $sort: { score: -1 } },

            {
                $limit: Math.min(
                    Math.max(parseInt(limit, 10) || 4, 1),
                    20,
                ),
            },
        ];

        const posts = await Posts.aggregate(pipeline);

        res.status(200).send(posts);
    } catch (error) {
        console.error('Aggregation error:', error);
        res.status(500).json({ message: error.message });
    }
});

// Create new post
router.post(
    '/',
    writeLimiter,
    auth,
    requirePermission('canUseAccount'),
    requirePermission('canCreatePosts'),
    async (req, res) => {
        try {
            // Posting requires a verified email — account email OR
            // verified recovery email (Anes, 2026-12-31: users who
            // registered with a mistyped account email but proved a
            // real recovery address can post). Login/browsing stay
            // open. Staff are exempt.
            const isStaff =
                req.currentUser?.role === 'Admin' ||
                req.currentUser?.role === 'Moderator';
            if (
                !isStaff &&
                !req.currentUser?.emailVerified &&
                !req.currentUser?.recoveryEmailVerified
            ) {
                return res.status(403).json({
                    success: false,
                    code: 'EMAIL_NOT_VERIFIED',
                    message:
                        'لازم تأكد بريدك الإلكتروني أو تضيف بريد استرداد مؤكد قبل نشر إعلان. تقدر تعمل هالشي من إعدادات حسابك.',
                });
            }

            const { category, type, ...postData } = req.body;

            // ============================================
            // Get category/subcategory schema
            // ============================================
            const schema = getPostSchema(category, type);

            // ============================================
            // Data to validate
            // ============================================
            const dataToValidate = {
                ...postData,
                category,
                type,
            };

            // ============================================
            // Validate. Use Joi's sanitized `value` (unknown fields are
            // stripped by the category schemas), never the raw body:
            // building from raw input let clients set featured, views,
            // likes, reviews, _id, etc.
            // ============================================
            const { error, value } = schema.validate(dataToValidate);

            if (error) {
                console.error('Validation error:', error.details[0]);

                return res.status(400).send(error.details[0].message);
            }

            // The image must be one this user uploaded through the
            // signed-upload flow (users/{userId}/...). Accepting an
            // arbitrary publicId would let a user point a post at
            // someone else's Cloudinary image and later delete it
            // by deleting their own post.
            const imagePublicId = value.image?.publicId;
            if (
                !value.image?.url ||
                !imagePublicId ||
                !imagePublicId.startsWith(`users/${req.payload._id}/`)
            ) {
                return res.status(400).json({
                    success: false,
                    code: 'INVALID_IMAGE',
                    message: 'A valid uploaded image is required',
                });
            }

            // ============================================
            // Create post. Server-owned fields are set here and cannot
            // be supplied by the client.
            // ============================================
            deriveGeoLocation(category, value);

            const post = new Posts({
                ...value,

                seller: req.payload._id,
                status: 'pending',
                featured: false,
                views: 0,
                likes: [],
                reviews: [],
                rejectionReason: '',
                reviewedBy: null,
                reviewedAt: null,
            });

            // ============================================
            // Save
            // ============================================
            await post.save();

            // ============================================
            // Sitemap
            // ============================================
            invalidateSitemapCache();

            // ============================================
            // Socket.IO
            // ============================================
            const io = req.app.get('io');

            // ============================================
            // Notify Admin + Moderator
            // ============================================
            notifyAdminsAndModerators(io, post).catch((error) => {
                console.error(
                    '[create-post] Admin/Moderator notification failed:',
                    error,
                );
            });

            // No public realtime event here: the post is still
            // 'pending'. 'product:new' is emitted on approval, so
            // unmoderated listings are not pushed to every client.

            // ============================================
            // Response
            // ============================================
            return res.status(201).send(post);
        } catch (error) {
            console.error('Error creating post:', error);

            return res.status(500).send(error.message);
        }
    },
);

// The signed-in seller's own listings in every state (pending,
// accepted, rejected, sold), so they can track moderation. Public
// profile/category reads stay accepted-only. Registered before
// '/:category' so "me" is not treated as a category name.
// Public real counts for homepage/About (no invented numbers).
router.get('/stats', async (req, res) => {
    try {
        const [posts, users] = await Promise.all([
            Posts.countDocuments({ status: 'accepted' }),
            Users.countDocuments({ accountStatus: { $ne: 'disabled' } }),
        ]);
        return res.json({ success: true, posts, users });
    } catch (err) {
        console.error('Stats error:', err);
        return res.status(500).json({ success: false });
    }
});

router.get('/me', auth, async (req, res) => {
    try {
        const posts = await Posts.find({ seller: req.payload._id })
            .populate({
                path: 'seller',
                select: 'name image slug _id',
            })
            .populate({
                path: 'reviews.user',
                select: 'name image slug _id',
            })
            .sort({ createdAt: -1 })
            .limit(200)
            .lean();

        return res.status(200).json({
            success: true,
            count: posts.length,
            posts,
        });
    } catch (error) {
        console.error('Failed to fetch own posts:', error);

        return res.status(500).json({
            success: false,
            message: 'Failed to fetch your posts',
        });
    }
});

router.get(
    '/pending',
    auth,
    requirePermission('canReviewPosts'),
    requireRole('Admin', 'Moderator'),
    async (req, res) => {
        try {
            const pending = await Posts.find({
                status: 'pending',
            })
                .populate({
                    path: 'seller',
                    select: 'name image slug _id',
                })
                .sort({ createdAt: -1 })
                .limit(200)
                .lean();

            return res.status(200).send(pending);
        } catch (error) {
            console.error('Failed to fetch pending posts:', error);

            return res.status(500).json({
                success: false,
                message: 'Failed to fetch pending posts',
            });
        }
    },
);

// Get spicific post by id
router.get('/spicific/:postId', optionalAuth, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.postId)) {
            return res.status(404).send('post not found');
        }

        const post = await Posts.findById(req.params.postId)
            .populate({
                path: 'seller',
                select: 'name image slug _id',
            })
            .populate({
                path: 'reviews.user',
                select: 'name image slug _id',
            });

        if (!post) {
            return res.status(404).send('post not found');
        }

        // Pending/rejected listings are not public: only the owner and
        // Admin/Moderator may view them (e.g. preview before approval).
        // Accepted and sold listings stay publicly viewable.
        if (post.status !== 'accepted' && post.status !== 'sold') {
            const requesterId = req.payload?._id?.toString();
            const sellerId = (post.seller?._id ?? post.seller)?.toString();
            const isOwner = requesterId && requesterId === sellerId;
            const isAdminOrMod =
                req.currentUser?.role === 'Admin' ||
                req.currentUser?.role === 'Moderator';

            if (!isOwner && !isAdminOrMod) {
                return res.status(404).send('post not found');
            }
        }

        res.status(200).send(post);
    } catch (error) {
        console.error('Get specific post error:', error);
        res.status(500).send(error.message);
    }
});

/* Update post */
router.put(
    '/:postId',
    auth,
    requireActiveAccount,
    requirePermission('canCreatePosts'),
    async (req, res) => {
        try {
            const post = await Posts.findById(req.params.postId);

            if (!post) {
                return res.status(404).send('Post not found');
            }

            const userId = req.payload._id.toString();
            const sellerId = (post.seller?._id ?? post.seller)?.toString();

            const isOwner = userId === sellerId;

            const isAdminOrMod =
                req.currentUser.role === 'Admin' ||
                req.currentUser.role === 'Moderator';

            if (!isOwner && !isAdminOrMod) {
                return res.status(403).send('Access denied');
            }

            // Dynamic Joi schema according to post category and type
            const schema = getPostSchema(post.category, post.type);

            const { error, value } = schema.validate(req.body, {
                abortEarly: false,
                allowUnknown: false,
                presence: 'optional',
                noDefaults: true,
            });

            if (error) {
                console.error('❌ Joi validation error:', error.details);

                return res.status(400).json({
                    success: false,
                    message: 'Validation failed',
                    errors: error.details.map((detail) => ({
                        field: detail.path.join('.'),
                        message: detail.message,
                    })),
                });
            }

            // Fields that must never be changed through this route
            const protectedFields = [
                'seller',
                'likes',
                'reviews',
                'category',
                'type',
                'status',
                'featured',
                'views',
                'rejectionReason',
                'reviewedBy',
                'reviewedAt',
                '_id',
                '__v',
                'createdAt',
                'updatedAt',
            ];

            for (const key of protectedFields) {
                delete value[key];
            }

            // A changed image must belong to the post's seller (same
            // signed-upload prefix as creation). An unchanged legacy
            // publicId is left alone so old listings stay editable.
            if (
                value.image?.publicId &&
                value.image.publicId !== post.image?.publicId &&
                !value.image.publicId.startsWith(`users/${sellerId}/`)
            ) {
                return res.status(400).json({
                    success: false,
                    code: 'INVALID_IMAGE',
                    message: 'A valid uploaded image is required',
                });
            }

            const wasRejected = post.status === 'rejected';
            const needsReview = isOwner && ['rejected', 'accepted'].includes(post.status);

            const mergedForGeo = deriveGeoLocation(post.category, {
                location: post.location,
                ...value,
            });
            if (mergedForGeo.geoLocation) {
                value.geoLocation = mergedForGeo.geoLocation;
            }

            // Update the existing discriminator document
            post.set(value);

            // Owner editing a rejected listing resubmits it for
            // review and staff are notified.
            if (needsReview) {
                post.status = 'pending';
                post.rejectionReason = '';
            }

            await post.save();

            if (needsReview) {
                const io = req.app.get('io');
                const staff = await Users.find({
                    role: { $in: ['Admin', 'Moderator'] },
                    accountStatus: { $ne: 'disabled' },
                }).select('_id').lean();
                for (const member of staff) {
                    notifyUser(io, member._id, {
                        type: 'post_resubmitted',
                        title: 'إعلان معدل بانتظار المراجعة',
                        body: `عدّل صاحب الإعلان "${post.product_name}"، وهو بانتظار مراجعة جديدة.`,
                        postId: post._id,
                        data: { productName: post.product_name || '' },
                    }).catch(() => undefined);
                }
            }

            invalidateSitemapCache();

            return res.status(200).send(post);
        } catch (error) {
            console.error('❌ Update post error:', error);
            console.error('Post ID:', req.params.postId);

            return res.status(500).json({
                success: false,
                message: error.message || 'Internal Server Error',
            });
        }
    },
);

// Delete post
router.delete(
    '/:postId',
    auth,
    requirePermission('canUseAccount'),
    requirePermission('canCreatePosts'),
    async (req, res) => {
        const { postId } = req.params;

        try {
            // Validate postId format
            if (!postId || postId === 'undefined' || postId === 'null') {
                return res.status(400).send('Invalid post ID');
            }

            const post = await Posts.findById(postId);
            if (!post) return res.status(404).send('This post is not found');

            // Safe access to seller.slug
            const isOwner =
                req.payload._id.toString() === post.seller.toString();

            const canDelete =
                req.currentUser.role === 'Admin' ||
                req.currentUser.role === 'Moderator' ||
                isOwner;

            if (!canDelete) {
                return res
                    .status(403)
                    .send(
                        "Access denied. You don't have permission to delete this post",
                    );
            }

            // Only destroy Cloudinary images that belong to the post's
            // seller; a foreign publicId (legacy/malicious data) must
            // not let deleting this post delete someone else's image.
            if (
                post.image &&
                post.image.publicId &&
                post.image.publicId.startsWith(
                    `users/${post.seller.toString()}/`,
                )
            ) {
                try {
                    await cloudinary.uploader.destroy(post.image.publicId);
                    console.log(`Deleted image: ${post.image.publicId}`);
                } catch (cloudinaryError) {
                    console.error(
                        'Cloudinary deletion failed:',
                        cloudinaryError,
                    );
                }
            }

            // Delete the post
            await post.deleteOne();

            invalidateSitemapCache();
            return res
                .status(200)
                .send('The post has been deleted successfully');
        } catch (error) {
            console.error('Delete Route Error:', error);
            // Send actual error for debugging (but hide in postion)
            return res.status(500).json({
                error: error.message,
                stack:
                    process.env.NODE_ENV === 'development'
                        ? error.stack
                        : undefined,
            });
        }
    },
);

//______________End-All-posts__________

router.get('/:category', async (req, res) => {
    try {
        const category = req.params.category;
        const post = await Posts.find({
            category: category.charAt(0).toUpperCase() + category.slice(1),
            // Public listing: approved posts only.
            status: 'accepted',
        })
            .populate({
                path: 'seller',
                select: 'name image slug _id',
            })
            .populate({
                path: 'reviews.user',
                select: 'name image slug _id',
            });

        // An empty category is a valid result, not an error: the
        // client renders [] as its empty state, while a 404 here was
        // shown as "check your internet connection".
        res.status(200).send(post);
    } catch (error) {
        res.status(500).send(error.message);
    }
});

// ----- Like / Unlike a post -----
// PATCH /api/posts/:postId/like

router.patch(
    '/:postId/like',
    auth,
    requirePermission('canUseAccount'),
    requirePermission('canCreatePosts'),
    async (req, res) => {
        try {
            const { postId } = req.params;
            const userId = req.payload._id.toString();

            const post = await Posts.findById(postId);

            if (!post) {
                return res.status(404).send({
                    message: 'Post not found',
                });
            }

            // ============================================
            // Block protection
            // ============================================

            const isBlocked = await isBlockedBetweenUsers(userId, post.seller);

            if (isBlocked) {
                return res.status(403).json({
                    success: false,
                    code: 'USER_BLOCKED',
                    message: 'You cannot interact with this user',
                });
            }

            const alreadyLiked = post.likes.includes(userId);

            if (alreadyLiked) {
                post.likes.pull(userId);
            } else {
                post.likes.push(userId);
            }

            await post.save();

            const sellerId = post.seller ? post.seller.toString() : null;

            if (!alreadyLiked && sellerId && sellerId !== userId) {
                const io = req.app.get('io');

                notifyUser(io, sellerId, {
                    type: 'post_liked',
                    title: 'إعجاب جديد بمنتجك ❤️',
                    body: `أعجب أحد المستخدمين بمنتجك "${post.product_name}".`,
                    sentBy: userId,
                    data: {
                        productId: String(post._id),
                        category: post.category || '',
                        brand: post.brand || '',
                        productName: post.product_name || '',
                    },
                }).catch((error) => {
                    console.error('[like] Seller notification failed:', error);
                });
            }

            return res.status(200).send({
                postId: post._id,
                liked: !alreadyLiked,
                totalLikes: post.likes.length,
            });
        } catch (error) {
            console.error('Like error:', error);

            return res.status(500).send({
                message: 'Internal server error',
            });
        }
    },
);

// PATCH the reviews for a specific post
router.patch(
    '/:postId/reviews',
    auth,
    requirePermission('canUseAccount'),
    requirePermission('canCreatePosts'),
    async (req, res) => {
        try {
            const { postId } = req.params;
            const { comment, rating } = req.body;
            const { _id } = req.payload;

            if (!comment || comment.trim().length === 0) {
                return res.status(400).send({
                    message: 'Comment is required',
                });
            }

            const numericRating = Number(rating);

            if (
                rating !== undefined &&
                (numericRating < 1 || numericRating > 5)
            ) {
                return res.status(400).send({
                    message: 'Rating must be between 1 and 5',
                });
            }

            const post = await Posts.findById(postId);

            if (!post) {
                return res.status(404).send({
                    message: 'Post not found',
                });
            }

            const isBlocked = await isBlockedBetweenUsers(_id, post.seller);

            if (isBlocked) {
                return res.status(403).json({
                    success: false,
                    code: 'USER_BLOCKED',
                    message: 'You cannot interact with this user',
                });
            }

            const newReview = {
                user: _id,
                comment: comment.trim(),
                rating: rating !== undefined ? numericRating : null,
                createdAt: new Date(),
            };

            post.reviews.push(newReview);

            await post.save();

            return res.status(201).send({
                message: 'Review added successfully',
                review: newReview,
            });
        } catch (error) {
            console.error('Review error:', error);

            return res.status(500).send({
                message: error.message,
            });
        }
    },
);

// Delete a specific review from a post
router.delete(
    '/:postId/reviews/:reviewId',
    requirePermission('canUseAccount'),
    requirePermission('canCreatePosts'),
    auth,
    async (req, res) => {
        try {
            const { postId, reviewId } = req.params;
            const userId = req.payload._id;

            const post = await Posts.findById(postId);

            if (!post) {
                return res.status(404).send({
                    message: 'Post not found',
                });
            }

            const isBlocked = await isBlockedBetweenUsers(userId, post.seller);

            if (isBlocked) {
                return res.status(403).json({
                    success: false,
                    code: 'USER_BLOCKED',
                    message: 'You cannot interact with this user',
                });
            }

            const review = post.reviews.id(reviewId);

            if (!review) {
                return res.status(404).send({
                    message: 'Review not found',
                });
            }

            // review.user is ObjectId
            if (String(review.user) !== String(userId)) {
                return res.status(403).send({
                    message: 'You cannot delete this review',
                });
            }

            review.deleteOne();

            await post.save();

            return res.send({
                message: 'Review deleted successfully',
            });
        } catch (error) {
            console.error('Delete review error:', error);

            return res.status(500).send({
                message: error.message,
            });
        }
    },
);

// Update a specific review for a post
router.patch(
    '/:postId/reviews/:reviewId',
    auth,
    requirePermission('canUseAccount'),
    requirePermission('canCreatePosts'),
    async (req, res) => {
        try {
            const { postId, reviewId } = req.params;
            const { comment, rating } = req.body;
            const userId = req.payload._id;

            const post = await Posts.findById(postId);

            if (!post) {
                return res.status(404).send({
                    message: 'Post not found',
                });
            }

            const review = post.reviews.id(reviewId);

            if (!review) {
                return res.status(404).send({
                    message: 'Review not found',
                });
            }

            // review.user is ObjectId
            if (String(review.user) !== String(userId)) {
                return res.status(403).send({
                    message: 'You cannot edit this review',
                });
            }

            if (comment !== undefined) {
                if (!comment.trim()) {
                    return res.status(400).send({
                        message: 'Comment is required',
                    });
                }

                review.comment = comment.trim();
            }

            if (rating !== undefined) {
                const numericRating = Number(rating);

                if (
                    !Number.isFinite(numericRating) ||
                    numericRating < 1 ||
                    numericRating > 5
                ) {
                    return res.status(400).send({
                        message: 'Rating must be between 1 and 5',
                    });
                }

                review.rating = numericRating;
            }

            review.updatedAt = new Date();

            await post.save();

            return res.send({
                message: 'Review updated successfully',
                review,
            });
        } catch (error) {
            console.error('Update review error:', error);

            return res.status(500).send({
                message: error.message,
            });
        }
    },
);

router.patch('/:postId/increment-views', async (req, res) => {
    try {
        const { postId } = req.params;

        const post = await Posts.findByIdAndUpdate(
            postId,
            { $inc: { views: 1 } },
            {
                new: true,
                runValidators: false,
            },
        );

        if (!post) {
            return res.status(404).json({
                success: false,
                message: 'Post not found',
            });
        }

        return res.status(200).json({
            success: true,
            views: post.views,
        });
    } catch (error) {
        console.error('Increment views error:', error);

        return res.status(500).json({
            success: false,
            message: 'Failed to increment post views',
            error: error.message,
        });
    }
});

// ============================================================================
// APPROVE POST
// PATCH /:postId/approve
// ============================================================================

router.patch(
    '/:postId/approve',
    auth,
    requirePermission('canReviewPosts'),
    requireRole('Admin', 'Moderator'),
    async (req, res) => {
        try {
            const { postId } = req.params;

            const before = await Posts.findByIdAndUpdate(
                postId,
                {
                    $set: {
                        status: 'accepted',
                        rejectionReason: '',
                        reviewedBy: req.payload._id,
                        reviewedAt: new Date(),
                    },
                },
                {
                    returnDocument: 'before',
                    runValidators: true,
                },
            ).lean();

            if (!before) {
                return res.status(404).json({
                    message: 'Post not found',
                });
            }

            const wasAlreadyAccepted = before.status === 'accepted';

            // Fetch the actual updated post from MongoDB.
            const updatedPost = await Posts.findById(postId).lean();

            if (!updatedPost) {
                return res.status(404).json({
                    message: 'Post not found after approval',
                });
            }

            const post = updatedPost;
            const io = req.app.get('io');

            if (!wasAlreadyAccepted) {
                // ------------------------------------------------------------
                // Sitemap cache
                // ------------------------------------------------------------

                try {
                    invalidateSitemapCache();
                } catch (error) {
                    console.error(
                        '[approve] Sitemap invalidation failed:',
                        error.message,
                    );
                }

                // ------------------------------------------------------------
                // Notify the seller
                // ------------------------------------------------------------

                if (post.seller) {
                    notifyUser(io, post.seller, {
                        type: 'post_approved',
                        title: 'تم قبول إعلانك ✅',
                        body: `إعلان "${post.product_name}" صار ظاهرًا للجميع.`,
                        postId: post._id,
                    }).catch((error) => {
                        console.error(
                            '[approve] Seller notification failed:',
                            error.message,
                        );
                    });
                } else {
                    console.warn(`[approve] Post ${post._id} has no seller`);
                }

                // ------------------------------------------------------------
                // Match saved searches
                // ------------------------------------------------------------

                matchSavedSearches(io, post)
                    .then((result) => {
                        console.log('[approve] Saved search matching result:', {
                            postId: String(post._id),
                            ...result,
                        });
                    })
                    .catch((error) => {
                        console.error(
                            '[approve] Saved search matching failed:',
                            error.message,
                        );
                    });

                // ------------------------------------------------------------
                // Notify frontend
                // ------------------------------------------------------------

                if (io) {
                    io.emit('product:new', post);
                }
            }

            return res.status(200).json({
                message: wasAlreadyAccepted
                    ? 'Post was already approved'
                    : 'Post approved successfully',
                post,
            });
        } catch (error) {
            console.error('[approve] Post approval failed:', error);

            return res.status(500).json({
                message: 'Failed to approve post',
            });
        }
    },
);

// ============================================================================
// REJECT POST
// PATCH /:postId/reject
//
// Body:
// {
//     "reason": "السبب"
// }
// ============================================================================

router.patch(
    '/:postId/reject',

    auth,

    requirePermission('canReviewPosts'),

    requireRole('Admin', 'Moderator'),

    async (req, res) => {
        try {
            const { postId } = req.params;

            const reason = String(req.body?.reason || '').trim();

            if (!reason) {
                return res.status(400).json({
                    success: false,
                    code: 'REJECTION_REASON_REQUIRED',
                    message: 'A rejection reason is required',
                });
            }

            // ----------------------------------------------------------------
            // Update post and return BEFORE version
            // ----------------------------------------------------------------

            const before = await Posts.findByIdAndUpdate(
                postId,

                {
                    $set: {
                        status: 'rejected',

                        rejectionReason: reason,

                        reviewedBy: req.payload._id,

                        reviewedAt: new Date(),
                    },
                },

                {
                    returnDocument: 'before',

                    runValidators: true,
                },
            ).lean();

            // ----------------------------------------------------------------
            // Post doesn't exist
            // ----------------------------------------------------------------

            if (!before) {
                return res.status(404).json({
                    message: 'Post not found',
                });
            }

            // ----------------------------------------------------------------
            // Updated object
            // ----------------------------------------------------------------

            const post = {
                ...before,

                status: 'rejected',

                rejectionReason: reason,

                reviewedBy: req.payload._id,

                reviewedAt: new Date(),
            };

            // ----------------------------------------------------------------
            // Don't notify if it was already rejected
            // ----------------------------------------------------------------

            const wasAlreadyRejected = before.status === 'rejected';

            if (!wasAlreadyRejected) {
                // ------------------------------------------------------------
                // Sitemap
                // ------------------------------------------------------------

                try {
                    invalidateSitemapCache();
                } catch (error) {
                    console.error(
                        '[reject] sitemap invalidation failed:',
                        error,
                    );
                }

                // ------------------------------------------------------------
                // Socket.IO
                // ------------------------------------------------------------

                const io = req.app.get('io');

                // ------------------------------------------------------------
                // Notification
                // ------------------------------------------------------------

                const sellerId = post.seller?._id || post.seller;

                if (sellerId) {
                    notifyUser(io, sellerId, {
                        type: 'post_rejected',

                        title: 'تم رفض إعلانك',

                        body: reason
                            ? `إعلان "${post.product_name}" ما انقبل. السبب: ${reason}`
                            : `إعلان "${post.product_name}" ما انقبل. تواصل مع الدعم لمعرفة السبب.`,

                        postId: post._id,

                        data: {
                            category: post.category || '',

                            subcategory: post.subcategory || '',

                            brand: post.brand || '',

                            productName: post.product_name || '',

                            rejectionReason: reason || '',
                        },
                    }).catch((error) => {
                        console.error('[reject] notify failed:', error);
                    });
                }
            }

            // ----------------------------------------------------------------
            // Response
            // ----------------------------------------------------------------

            return res.status(200).json({
                message: wasAlreadyRejected
                    ? 'Post was already rejected'
                    : 'Post rejected successfully',

                post,
            });
        } catch (error) {
            console.error('Reject post error:', error);

            return res.status(500).json({
                message: 'Failed to reject post',
            });
        }
    },
);

module.exports = router;
