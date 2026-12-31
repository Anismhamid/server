const express = require('express');

const auth = require('../middlewares/auth');
const { requireRole } = require('../middlewares/userPermissions');

const Post = require('../models/post');
const User = require('../models/User');
const Report = require('../models/Report');

const router = express.Router();

const TIME_ZONE = 'Asia/Jerusalem';

// بداية اليوم بتوقيت القدس كـ Date (UTC) — حتى «اليوم» باللوحة
// يطابق يوم المستخدم مش يوم السيرفر (Render شغّال UTC).
const startOfDayInTimeZone = (offsetDays = 0) => {
    const now = new Date();
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: TIME_ZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).formatToParts(now);
    const get = (type) => Number(parts.find((p) => p.type === type).value);
    // منتصف ليل UTC لليوم المحلي، بعدين نصحّح بفرق التوقيت الفعلي
    const utcMidnight = Date.UTC(get('year'), get('month') - 1, get('day'));
    const localAsUtc = new Date(
        now.toLocaleString('en-US', { timeZone: TIME_ZONE }),
    ).getTime();
    const offsetMs = localAsUtc - now.getTime();
    return new Date(utcMidnight - offsetMs + offsetDays * 86400000);
};

const dayKeyInTimeZone = (date) =>
    new Intl.DateTimeFormat('en-CA', {
        timeZone: TIME_ZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(date);

const TIME_FRAMES = {
    today: () => startOfDayInTimeZone(0),
    '7days': () => startOfDayInTimeZone(-6),
    month: () => {
        const start = startOfDayInTimeZone(0);
        const parts = dayKeyInTimeZone(start).split('-');
        return new Date(
            start.getTime() - (Number(parts[2]) - 1) * 86400000,
        );
    },
    '30days': () => startOfDayInTimeZone(-29),
    '90days': () => startOfDayInTimeZone(-89),
    year: () => startOfDayInTimeZone(-364),
    all: () => null,
};

// GET /api/admin/stats
// عدّادات حقيقية من قاعدة البيانات للوحة الإدارة (بدل أول 20 إعلان
// مقبول من القائمة العامة، اللي كانت تخلّي «قيد المراجعة» دايماً صفر).
// عدّادات الحالة والمستخدمين والبلاغات دايماً شاملة؛ timeFrame
// بيأثر بس على مجاميع نشاط الإعلانات (قيمة/مشاهدات/فئات/الأشهر).
router.get(
    '/',
    auth,
    requireRole('Admin', 'Moderator'),
    async (req, res) => {
        try {
            const timeFrame = TIME_FRAMES[req.query.timeFrame]
                ? req.query.timeFrame
                : 'all';
            const since = TIME_FRAMES[timeFrame]();
            const todayStart = startOfDayInTimeZone(0);
            const monthStart = TIME_FRAMES.month();
            const weekStart = startOfDayInTimeZone(-6);

            const activityMatch = { status: 'accepted' };
            if (since) activityMatch.createdAt = { $gte: since };

            const [
                postStatusCounts,
                activeProducts,
                newProductsToday,
                newProductsMonth,
                activityAgg,
                categoryAgg,
                trendAgg,
                popularAgg,
                sellerAgg,
                userAgg,
                reportAgg,
            ] = await Promise.all([
                Post.aggregate([
                    { $group: { _id: '$status', count: { $sum: 1 } } },
                ]),
                Post.countDocuments({
                    status: 'accepted',
                    in_stock: { $ne: false },
                }),
                Post.countDocuments({ createdAt: { $gte: todayStart } }),
                Post.countDocuments({ createdAt: { $gte: monthStart } }),
                Post.aggregate([
                    { $match: activityMatch },
                    {
                        $group: {
                            _id: null,
                            count: { $sum: 1 },
                            totalViews: { $sum: { $ifNull: ['$views', 0] } },
                            totalLikes: {
                                $sum: { $size: { $ifNull: ['$likes', []] } },
                            },
                            totalValue: { $sum: { $ifNull: ['$price', 0] } },
                            highestPrice: { $max: '$price' },
                            lowestPrice: {
                                $min: {
                                    $cond: [
                                        { $gt: ['$price', 0] },
                                        '$price',
                                        null,
                                    ],
                                },
                            },
                            totalDiscountValue: {
                                $sum: {
                                    $cond: [
                                        '$sale',
                                        {
                                            $multiply: [
                                                { $ifNull: ['$price', 0] },
                                                {
                                                    $divide: [
                                                        {
                                                            $ifNull: [
                                                                '$discount',
                                                                0,
                                                            ],
                                                        },
                                                        100,
                                                    ],
                                                },
                                            ],
                                        },
                                        0,
                                    ],
                                },
                            },
                            sellers: { $addToSet: '$seller' },
                        },
                    },
                ]),
                Post.aggregate([
                    { $match: activityMatch },
                    {
                        $group: {
                            _id: '$category',
                            count: { $sum: 1 },
                            likes: {
                                $sum: { $size: { $ifNull: ['$likes', []] } },
                            },
                            totalValue: { $sum: { $ifNull: ['$price', 0] } },
                        },
                    },
                    { $sort: { count: -1 } },
                ]),
                Post.aggregate([
                    {
                        $match: {
                            status: 'accepted',
                            createdAt: { $gte: weekStart },
                        },
                    },
                    {
                        $group: {
                            _id: {
                                $dateToString: {
                                    format: '%Y-%m-%d',
                                    date: '$createdAt',
                                    timezone: TIME_ZONE,
                                },
                            },
                            count: { $sum: 1 },
                        },
                    },
                ]),
                Post.aggregate([
                    { $match: activityMatch },
                    {
                        $addFields: {
                            likesCount: {
                                $size: { $ifNull: ['$likes', []] },
                            },
                        },
                    },
                    {
                        $addFields: {
                            score: {
                                $add: [
                                    { $multiply: ['$likesCount', 2] },
                                    { $ifNull: ['$views', 0] },
                                ],
                            },
                        },
                    },
                    { $sort: { score: -1, createdAt: -1 } },
                    { $limit: 10 },
                    {
                        $project: {
                            product_name: 1,
                            category: 1,
                            price: 1,
                            views: 1,
                            likesCount: 1,
                            in_stock: 1,
                            image: 1,
                            seller: 1,
                            createdAt: 1,
                        },
                    },
                ]),
                Post.aggregate([
                    { $match: activityMatch },
                    {
                        $group: {
                            _id: '$seller',
                            productsCount: { $sum: 1 },
                            totalLikes: {
                                $sum: { $size: { $ifNull: ['$likes', []] } },
                            },
                            totalViews: { $sum: { $ifNull: ['$views', 0] } },
                            totalValue: { $sum: { $ifNull: ['$price', 0] } },
                        },
                    },
                    { $sort: { productsCount: -1, totalViews: -1 } },
                    { $limit: 10 },
                ]),
                User.aggregate([
                    {
                        $group: {
                            _id: null,
                            total: { $sum: 1 },
                            newToday: {
                                $sum: {
                                    $cond: [
                                        { $gte: ['$createdAt', todayStart] },
                                        1,
                                        0,
                                    ],
                                },
                            },
                            newMonth: {
                                $sum: {
                                    $cond: [
                                        { $gte: ['$createdAt', monthStart] },
                                        1,
                                        0,
                                    ],
                                },
                            },
                            online: {
                                $sum: { $cond: ['$status', 1, 0] },
                            },
                            admins: {
                                $sum: {
                                    $cond: [
                                        { $eq: ['$role', 'Admin'] },
                                        1,
                                        0,
                                    ],
                                },
                            },
                            moderators: {
                                $sum: {
                                    $cond: [
                                        { $eq: ['$role', 'Moderator'] },
                                        1,
                                        0,
                                    ],
                                },
                            },
                            clients: {
                                $sum: {
                                    $cond: [
                                        { $eq: ['$role', 'Client'] },
                                        1,
                                        0,
                                    ],
                                },
                            },
                        },
                    },
                ]),
                Report.aggregate([
                    { $group: { _id: '$status', count: { $sum: 1 } } },
                ]),
            ]);

            const byStatus = Object.fromEntries(
                postStatusCounts.map((row) => [row._id, row.count]),
            );
            const accepted = byStatus.accepted || 0;
            const pending = byStatus.pending || 0;
            const rejected = byStatus.rejected || 0;
            const sold = byStatus.sold || 0;
            const totalPosts = accepted + pending + rejected + sold;

            const activity = activityAgg[0] || {
                count: 0,
                totalViews: 0,
                totalLikes: 0,
                totalValue: 0,
                highestPrice: 0,
                lowestPrice: 0,
                totalDiscountValue: 0,
                sellers: [],
            };

            const categoryTotal =
                categoryAgg.reduce((sum, row) => sum + row.count, 0) || 1;
            const productsByCategory = categoryAgg.map((row) => ({
                category: row._id || 'غير مصنف',
                count: row.count,
                percentage: (row.count / categoryTotal) * 100,
                totalValue: row.totalValue,
                likes: row.likes,
            }));

            const trendByDay = Object.fromEntries(
                trendAgg.map((row) => [row._id, row.count]),
            );
            const productsByDate = Array.from({ length: 7 }, (_, i) => {
                const date = dayKeyInTimeZone(
                    new Date(weekStart.getTime() + i * 86400000 + 43200000),
                );
                return { date, count: trendByDay[date] || 0 };
            });

            // أسماء البائعين للأشهر/أفضل البائعين (بدون أي بيانات خاصة)
            const sellerIds = [
                ...new Set(
                    [...popularAgg, ...sellerAgg]
                        .map((row) => row.seller || row._id)
                        .filter(Boolean)
                        .map(String),
                ),
            ];
            const sellers = sellerIds.length
                ? await User.find({ _id: { $in: sellerIds } })
                      .select('name slug image role')
                      .lean()
                : [];
            const sellerById = new Map(
                sellers.map((seller) => [String(seller._id), seller]),
            );
            const sellerName = (seller) =>
                seller
                    ? `${seller.name?.first ?? ''} ${seller.name?.last ?? ''}`.trim()
                    : '';

            const users = userAgg[0] || {
                total: 0,
                newToday: 0,
                newMonth: 0,
                online: 0,
                admins: 0,
                moderators: 0,
                clients: 0,
            };

            const reportsByStatus = Object.fromEntries(
                reportAgg.map((row) => [row._id, row.count]),
            );
            const openReports =
                (reportsByStatus.pending || 0) +
                (reportsByStatus.reviewing || 0);

            return res.json({
                success: true,
                statistics: {
                    totalProducts: totalPosts,
                    acceptedProducts: accepted,
                    activeProducts,
                    soldPosts: sold,
                    totalPendingPosts: pending,
                    rejectedPosts: rejected,
                    openReports,
                    totalReports: Object.values(reportsByStatus).reduce(
                        (sum, count) => sum + count,
                        0,
                    ),
                    newProductsToday,
                    newProductsMonth,
                    onlineUsers: users.online,
                    totalUsers: users.total,
                    newUsersToday: users.newToday,
                    newUsersMonth: users.newMonth,
                    activeSellers: (activity.sellers || []).filter(Boolean)
                        .length,
                    totalAdmins: users.admins,
                    totalModerators: users.moderators,
                    totalClients: users.clients,
                    totalLikes: activity.totalLikes,
                    totalViews: activity.totalViews,
                    averageLikesPerProduct: activity.count
                        ? Math.round(
                              (activity.totalLikes / activity.count) * 10,
                          ) / 10
                        : 0,
                    averageViewsPerProduct: activity.count
                        ? Math.round(
                              (activity.totalViews / activity.count) * 10,
                          ) / 10
                        : 0,
                    totalProductValue: activity.totalValue,
                    averageProductPrice: activity.count
                        ? Math.round(activity.totalValue / activity.count)
                        : 0,
                    highestPricedProduct: activity.highestPrice || 0,
                    lowestPricedProduct: activity.lowestPrice || 0,
                    totalDiscountValue: Math.round(
                        activity.totalDiscountValue || 0,
                    ),
                    productsByCategory,
                    topCategories: productsByCategory.slice(0, 5),
                    mostPopularProducts: popularAgg.map((post) => {
                        const seller = sellerById.get(String(post.seller));
                        return {
                            id: String(post._id),
                            name: post.product_name || 'منتج بدون اسم',
                            image: post.image?.url,
                            likes: post.likesCount || 0,
                            views: post.views || 0,
                            price: post.price || 0,
                            status: post.in_stock ? 'active' : 'sold',
                            seller: {
                                name: sellerName(seller) || 'بائع غير معروف',
                                link: `/customer-profile/${seller?.slug ?? ''}`,
                                slug: seller?.slug ?? '',
                                user: post.seller ? String(post.seller) : '',
                            },
                            category: post.category || 'غير مصنف',
                            createdAt: post.createdAt,
                        };
                    }),
                    topSellers: sellerAgg
                        .filter((row) => row._id)
                        .map((row) => {
                            const seller = sellerById.get(String(row._id));
                            return {
                                _id: String(row._id),
                                name: sellerName(seller) || 'مستخدم',
                                avatar: seller?.image?.url,
                                productsCount: row.productsCount,
                                totalLikes: row.totalLikes,
                                totalViews: row.totalViews,
                                totalValue: row.totalValue,
                                role: seller?.role || 'Client',
                            };
                        }),
                    productsByDate,
                },
            });
        } catch (error) {
            console.error('Admin stats error:', error);
            return res.status(500).json({
                success: false,
                code: 'ADMIN_STATS_ERROR',
                message: 'Failed to load admin statistics',
            });
        }
    },
);

module.exports = router;
