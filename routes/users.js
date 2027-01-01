const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const mongoose = require('mongoose');
const User = require('../models/User');
const Message = require('../models/Message');
const Posts = require('../models/post');
const Block = require('../models/Block');
const Jwt = require('jsonwebtoken');
const { compareSync, genSaltSync, hashSync } = require('bcryptjs');
const _ = require('lodash');
const auth = require('../middlewares/auth');
const { verifyGoogleToken } = require('../utils/googleAuth');
const { userSchema, loginSchema } = require('../schema/userSchema');
const completeUserSchema = require('../schema/completeUserSchema');
const editUserProfileSchema = require('../schema/editUserProfile');
const chalk = require('chalk');
const rateLimit = require('express-rate-limit');
const { setAuthCookie, clearAuthCookie } = require('../utils/authCookie');
const optionalAuth = require('../middlewares/optionalAuth');
const { notifyUser } = require('../services/notify');
const presence = require('../sockets/presence');
const sendWelcome = (io, user) => notifyUser(io, user._id, {
    type: 'welcome',
    title: '🎉 أهلاً فيك بصفقة — نورتنا!',
    body: 'انضممت لأول سوق إلكتروني من أم الفحم ولأهل المنطقة 🏠 هون بتبيع وبتشتري من ناس قراب منك، بدون وسيط وبدون عمولات. ولأنك جديد معنا، هاي ميزاتك من أول يوم: ✅ النشر بصفقة مجاني دائماً — بدون اشتراك وبدون رسوم، اليوم وبكرة. ⭐ والترويج المموّل، اللي هو خدمة مدفوعة، شغال إلك ببلاش حالياً لأنك من المشتركين الجدد بفترة الإطلاق: إعلانك الجديد بيظهر بقسم الإعلانات المميزة بالصفحة الرئيسية قدام كل الزوار، وهي خدمة رح تصير مدفوعة بعدين — استغلها هلق وخلّي إعلانك يوصل لأكبر عدد. 📸 انشر بصور واضحة وسعر منافس، وتواصل مباشرة مع المشترين بالمحادثة. اضغط على هالإشعار وافتح دليل الاستخدام — دقيقتين وبتعرف كيف تنشر إعلانك الأول وتبيع وتشتري بأمان. يلا، أول إعلان إلك بيستناك! 🚀',
    data: { url: '/guide', screen: 'guide' },
}).catch(() => undefined);

const {
    requirePermission,
    requireRole,
    setPermission,
} = require('../middlewares/userPermissions');

const {
    updateUserPermission,
} = require('../utils/permissionHandler/updateUserPermission');

const {
    forgotPassword,
    resetPassword,
    sendVerificationEmail,
    verifyEmail,
    resendVerification,
    changeEmail,
    setRecoveryEmail,
} = require('../controllers/authController');

// ============================================================
// ERROR HELPERS — توحيد شكل الأخطاء
// ============================================================

const sendError = (res, status, code, message) => {
    return res.status(status).json({
        success: false,
        code,
        message,
    });
};

// users role
const roleType = {
    Admin: 'Admin',
    Moderator: 'Moderator',
    Client: 'Client',
};

// ============================================================
// TOKEN
// ============================================================

const generateToken = (user) => {
    return Jwt.sign(
        {
            _id: user._id,
            tokenVersion: user.tokenVersion ?? 0,
            name: {
                first: user.name?.first,
                last: user.name?.last,
            },
            slug: user.slug,
            role: user.role,
            image: {
                url: user.image?.url,
            },
            phone: {
                phone_1: user.phone?.phone_1,
                phone_2: user.phone?.phone_2,
            },
            address: {
                city: user.address?.city,
                street: user.address?.street,
                houseNumber: user.address?.houseNumber,
            },

            // Online / Offline (live socket presence)
            status: presence.isOnline(user._id),

            // حالة الحساب
            accountStatus: user.accountStatus,

            // صلاحيات الحساب
            permissions: {
                canLogin: user.permissions?.canLogin ?? true,
                canCreatePosts: user.permissions?.canCreatePosts ?? true,
                canSendMessages: user.permissions?.canSendMessages ?? true,
                canSendOffers: user.permissions?.canSendOffers ?? true,
                canUseAccount: user.permissions?.canUseAccount ?? true,
                canAccessExistingData:
                    user.permissions?.canAccessExistingData ?? true,
            },
        },
        process.env.JWT_SECRET,
        {
            expiresIn: '7d',
            algorithm: 'HS256',
        },
    );
};

// ============================================================
// RATE LIMITERS
// ============================================================

const forgotPasswordLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    message: {
        success: false,
        code: 'RATE_LIMITED',
        message: 'Too many requests, try again later',
    },
});

const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: {
        success: false,
        code: 'RATE_LIMITED',
        message: 'Too many login attempts, try again later',
    },
});

// ============================================================
// PASSWORD RESET
// ============================================================

router.post('/forgot-password', forgotPasswordLimiter, forgotPassword);
router.post('/reset-password/:token', forgotPasswordLimiter, resetPassword);
router.post('/verify-email/:token', verifyEmail);
router.post(
    '/resend-verification',
    auth,
    forgotPasswordLimiter,
    resendVerification,
);
// Account email is fixed by policy: users cannot change it.
// (Recovery/contact email below may differ and is verified.)
router.post('/change-email', auth, (req, res) =>
    sendError(
        res,
        403,
        'EMAIL_CHANGE_DISABLED',
        'لا يمكن تغيير بريد الحساب الإلكتروني',
    ),
);
router.post(
    '/recovery-email',
    auth,
    forgotPasswordLimiter,
    setRecoveryEmail,
);

// ============================================================
// ACCOUNT SETTINGS (privacy + notification preferences)
// ============================================================

router.patch('/me/settings', auth, async (req, res) => {
    try {
        const user = await User.findById(req.payload._id);
        if (!user) {
            return sendError(res, 404, 'USER_NOT_FOUND', 'User not found');
        }

        const privacyKeys = ['showPhoneOnProfile', 'showEmailOnProfile'];
        const notificationKeys = [
            'emailMessages',
            'emailOffers',
            'emailPromotions',
        ];

        user.privacy = user.privacy || {};
        user.notificationPreferences = user.notificationPreferences || {};

        for (const key of privacyKeys) {
            if (typeof req.body?.privacy?.[key] === 'boolean') {
                user.privacy[key] = req.body.privacy[key];
            }
        }
        for (const key of notificationKeys) {
            if (
                typeof req.body?.notificationPreferences?.[key] === 'boolean'
            ) {
                user.notificationPreferences[key] =
                    req.body.notificationPreferences[key];
            }
        }

        await user.save();

        return res.status(200).json({
            success: true,
            privacy: user.privacy,
            notificationPreferences: user.notificationPreferences,
        });
    } catch (error) {
        console.error('Update settings error:', error);
        return sendError(res, 500, 'SETTINGS_ERROR', 'Internal server error');
    }
});

// ============================================================
// DATA EXPORT (the user's own data, JSON download)
// ============================================================

router.get('/me/export', auth, async (req, res) => {
    try {
        const userId = req.payload._id;
        const [user, posts, messages] = await Promise.all([
            User.findById(userId).select('-password -pushTokens -resetPasswordToken -emailVerificationToken -recoveryVerificationToken -tokenVersion').lean(),
            Posts.find({ seller: userId }).lean(),
            Message.find({
                $or: [{ from: userId }, { to: userId }],
            })
                .sort({ createdAt: -1 })
                .limit(1000)
                .lean(),
        ]);

        if (!user) {
            return sendError(res, 404, 'USER_NOT_FOUND', 'User not found');
        }

        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader(
            'Content-Disposition',
            'attachment; filename="safqa-my-data.json"',
        );

        return res.status(200).send(
            JSON.stringify(
                {
                    exportedAt: new Date().toISOString(),
                    account: user,
                    listings: posts,
                    messages,
                },
                null,
                2,
            ),
        );
    } catch (error) {
        console.error('Export data error:', error);
        return sendError(res, 500, 'EXPORT_ERROR', 'Internal server error');
    }
});

// ============================================================
// PUSH TOKENS
// ============================================================

// Save FCM push token
router.patch('/push-token', auth, async (req, res) => {
    try {
        const { pushToken } = req.body;

        if (
            !pushToken ||
            typeof pushToken !== 'string' ||
            pushToken.trim().length === 0
        ) {
            return sendError(
                res,
                400,
                'INVALID_PUSH_TOKEN',
                'Valid push token is required',
            );
        }

        if (pushToken.length < 20) {
            return sendError(
                res,
                400,
                'INVALID_PUSH_TOKEN',
                'Invalid push token format',
            );
        }

        const user = await User.findByIdAndUpdate(
            req.payload._id,
            {
                $addToSet: { pushTokens: pushToken.trim() },
            },
            { new: true },
        );

        if (!user) {
            return sendError(res, 404, 'USER_NOT_FOUND', 'User not found');
        }

        console.info('Push token updated:', {
            userId: req.payload._id,
            totalTokens: user.pushTokens.length,
        });

        return res.json({
            success: true,
            message: 'Push token saved successfully',
        });
    } catch (error) {
        console.error('Error saving push token:', {
            userId: req.payload._id,
            error: error.message,
        });

        if (error.name === 'CastError') {
            return sendError(res, 400, 'INVALID_USER_ID', 'Invalid user ID');
        }

        return sendError(
            res,
            500,
            'PUSH_TOKEN_SAVE_ERROR',
            'Failed to save push token',
        );
    }
});

router.delete('/push-token', auth, async (req, res) => {
    try {
        const user = await User.findById(req.payload._id).select('-password -pushTokens -resetPasswordToken -emailVerificationToken -recoveryVerificationToken -tokenVersion');

        if (!user) {
            return sendError(res, 404, 'USER_NOT_FOUND', 'User not found');
        }

        user.pushTokens = [];

        await user.save();

        return res.json({
            success: true,
            message: 'Push token removed',
        });
    } catch (error) {
        console.error('Remove push token error:', error);

        return sendError(
            res,
            500,
            'PUSH_TOKEN_REMOVE_ERROR',
            'Failed to remove push token',
        );
    }
});

// ============================================================
// REGISTER
// ============================================================

router.post('/', loginLimiter, async (req, res) => {
    try {
        // validate the body; strip unknown fields (e.g. a client-supplied
        // `role`) and use the sanitized value below, never raw req.body
        const { error, value } = userSchema.validate(req.body, {
            abortEarly: false,
            stripUnknown: true,
        });

        if (error) {
            return res.status(400).json({
                success: false,
                code: 'VALIDATION_ERROR',
                message: error.details.map((d) => d.message).join(', '),
            });
        }

        // check email
        let user = await User.findOne({ email: value.email }).select(
            '-password',
        );
        if (user) {
            return sendError(res, 409, 'EMAIL_EXISTS', 'Email already exists');
        }

        // check slug (منع race condition)
        if (value.slug) {
            const existingSlug = await User.findOne({
                slug: value.slug,
            }).select('_id');

            if (existingSlug) {
                return sendError(
                    res,
                    409,
                    'SLUG_EXISTS',
                    'Username already taken',
                );
            }
        }

        user = new User({
            ...value,
            personalEmail: value.personalEmail || value.email,

            // Always a regular client at registration; roles are only
            // changed later by an existing Admin.
            role: 'Client',
            emailVerified: false,

            registeredAt: new Date(),

            // Presence comes from sockets: offline until the
            // new user's first socket connects.
            status: false,

            accountStatus: 'active',

            permissions: {
                canLogin: true,
                canCreatePosts: true,
                canSendMessages: true,
                canSendOffers: true,
                canUseAccount: true,
                canAccessExistingData: true,
            },
        });

        const salt = genSaltSync(10);
        user.password = hashSync(user.password, salt);

        await user.save();

        // Email verification link (required before posting). A mail
        // failure must not fail registration: the user can resend
        // from their account.
        try {
            await sendVerificationEmail(user);
        } catch (mailError) {
            console.error('Verification email failed:', mailError);
        }

        const io = req.app.get('io');
        presence.emitToStaff('user:registered', {
            userId: user._id.toString(),
            name: user.name,
        });
        sendWelcome(io, user);

        // create token
        const token = generateToken(user);
        setAuthCookie(res, token);

        return res.status(201).json({
            success: true,
            message: 'Account created successfully',
        });
    } catch (error) {
        console.error('Register error:', error);

        // منع race condition على unique slug
        if (error.code === 11000) {
            const field = Object.keys(error.keyPattern || {})[0];

            if (field === 'slug') {
                return sendError(
                    res,
                    409,
                    'SLUG_EXISTS',
                    'Username already taken',
                );
            }

            if (field === 'email') {
                return sendError(
                    res,
                    409,
                    'EMAIL_EXISTS',
                    'Email already exists',
                );
            }
        }

        return sendError(res, 500, 'REGISTER_ERROR', 'Internal server error');
    }
});

// ============================================================
// LOGIN
// ============================================================

router.post('/login', loginLimiter, async (req, res) => {
    try {
        const { error } = loginSchema.validate(req.body);

        if (error) {
            return sendError(
                res,
                400,
                'VALIDATION_ERROR',
                error.details[0].message,
            );
        }

        const user = await User.findOne({
            email: req.body.email,
        }).select('+password');

        if (!user) {
            return sendError(
                res,
                400,
                'INVALID_CREDENTIALS',
                'Invalid email or password',
            );
        }

        if (
            user.accountStatus === 'disabled' ||
            user.permissions?.canLogin === false
        ) {
            return sendError(
                res,
                403,
                'LOGIN_DISABLED',
                'Login is disabled for this account',
            );
        }

        if (!user.password) {
            return sendError(
                res,
                400,
                'NO_PASSWORD',
                'This account has no password',
            );
        }

        const isValid = compareSync(req.body.password, user.password);

        if (!isValid) {
            return sendError(
                res,
                400,
                'INVALID_CREDENTIALS',
                'Invalid email or password',
            );
        }

        // حماية activity
        if (!Array.isArray(user.activity)) {
            user.activity = [];
        }

        user.activity.push(new Date().toLocaleString());
        // Online is set by the socket connection, not login.

        await user.save();

        presence.emitToStaff('user:newUserLoggedIn', {
            userId: user._id.toString(),
        });

        const token = generateToken(user);
        setAuthCookie(res, token);

        return res.status(200).json({
            success: true,
            message: 'Login successful',
        });
    } catch (error) {
        console.error('Login error:', error);

        return sendError(res, 500, 'LOGIN_ERROR', 'Internal server error');
    }
});

// ============================================================
// GOOGLE OAUTH
// ============================================================

router.get('/google/verify/:id', async (req, res) => {
    try {
        const user = await User.findOne({ googleId: req.params.id }).select(
            '_id',
        );
        return res.send({ exists: Boolean(user) });
    } catch (error) {
        console.error('Google verify error:', error);
        return res.send({ exists: false });
    }
});

function generateSlug(first, last) {
    const safeFirst = (first || 'user').toLowerCase();
    const safeLast = (last || '').toLowerCase();
    return `${safeFirst}-${safeLast}-${Date.now()}`.replace(/-+/g, '-');
}

router.post('/google', async (req, res) => {
    try {
        const io = req.app.get('io');

        const { credentialToken } = req.body;
        if (!credentialToken) {
            return sendError(res, 400, 'MISSING_GOOGLE_TOKEN', 'Missing token');
        }

        const payload = await verifyGoogleToken(credentialToken);

        if (!payload || !payload.sub || !payload.email) {
            return sendError(
                res,
                400,
                'INVALID_GOOGLE_PAYLOAD',
                'Invalid Google payload',
            );
        }

        if (payload.email_verified !== true) {
            return sendError(
                res,
                401,
                'EMAIL_NOT_VERIFIED',
                'Google email is not verified',
            );
        }

        // Look up by Google identity first: an already-linked account
        // is proven to belong to this Google user.
        let user = await User.findOne({ googleId: payload.sub });

        if (!user) {
            const byEmail = await User.findOne({ email: payload.email });

            if (byEmail) {
                // An email match alone is NOT proof: password
                // registration never verified the email, so anyone
                // could pre-register someone else's address and wait
                // for them to "Sign in with Google" into the
                // attacker's account. Only auto-link when the account
                // email was already verified; otherwise the owner must
                // log in with their password (or reset it via email)
                // and link Google from an authenticated session
                // (POST /google/link).
                if (!byEmail.emailVerified) {
                    return sendError(
                        res,
                        409,
                        'GOOGLE_LINK_REQUIRES_LOGIN',
                        'An account with this email already exists. Log in with your password first, then link Google.',
                    );
                }

                if (byEmail.googleId && byEmail.googleId !== payload.sub) {
                    return sendError(
                        res,
                        409,
                        'GOOGLE_ACCOUNT_MISMATCH',
                        'This email is linked to a different Google account',
                    );
                }

                byEmail.googleId = payload.sub;
                user = byEmail;
            }
        }

        if (user) {
            if (
                user.accountStatus === 'disabled' ||
                user.permissions?.canLogin === false
            ) {
                return sendError(
                    res,
                    403,
                    'LOGIN_DISABLED',
                    'Login is disabled for this account',
                );
            }

            user.emailVerified = true;

            // A Google-verified address counts as a verified
            // recovery email, so reset mail goes there.
            if (!user.recoveryEmailVerified) {
                user.recoveryEmail = payload.email.toLowerCase();
                user.recoveryEmailVerified = true;
            }

            if (!Array.isArray(user.activity)) {
                user.activity = [];
            }

            user.activity.push(new Date().toLocaleString('he-IL'));

            // Online is set by the socket connection, not login.
            await user.save();

            const token = generateToken(user);

            presence.emitToStaff('user:newUserLoggedIn', {
                userId: user._id.toString(),
                slug: user.slug,
            });

            setAuthCookie(res, token);

            return res.status(200).json({
                success: true,
                message: 'Login successful',
            });
        }

        // --- null-safe access ---
        const phoneFromClient = req.body.phone || {};
        const addressFromClient = req.body.address || {};

        // slug: نستخدم slug من العميل إذا أُرسل، وإلا نولّد واحداً
        const requestedSlug =
            typeof addressFromClient.slug === 'string' &&
            addressFromClient.slug.trim().length >= 3
                ? addressFromClient.slug.trim().toLowerCase()
                : null;

        let finalSlug = requestedSlug;

        if (finalSlug) {
            const slugTaken = await User.findOne({ slug: finalSlug }).select(
                '_id',
            );
            if (slugTaken) finalSlug = null;
        }

        if (!finalSlug) {
            finalSlug = generateSlug(payload.given_name, payload.family_name);
        }

        user = new User({
            name: {
                first: payload.given_name || 'Google',
                last: payload.family_name || 'User',
            },
            phone: {
                phone_1: phoneFromClient.phone_1 || '',
                phone_2: phoneFromClient.phone_2 || '',
            },
            address: {
                city: addressFromClient.city || '',
                street: addressFromClient.street || '',
                houseNumber: addressFromClient.houseNumber || '',
            },
            email: payload.email,
            personalEmail: payload.email,
            recoveryEmail: payload.email.toLowerCase(),
            recoveryEmailVerified: true,
            // Random unknown password: the Google subject id is an
            // identifier, not a secret, and must never work as a
            // password for email/password login. The user can set a
            // real password later via the reset flow.
            password: hashSync(crypto.randomBytes(32).toString('hex'), 10),
            emailVerified: true,
            image: {
                url: payload.picture || '',
                alt: `${payload.given_name || ''} ${
                    payload.family_name || ''
                }`.trim(),
            },
            role: 'Client',
            activity: [new Date().toLocaleString('he-IL')],
            registeredAt: new Date(),
            googleId: payload.sub,
            status: false,

            accountStatus: 'active',

            permissions: {
                canLogin: true,
                canCreatePosts: true,
                canSendMessages: true,
                canSendOffers: true,
                canUseAccount: true,
                canAccessExistingData: true,
            },
            slug: finalSlug,
        });

        await user.save();
        sendWelcome(io, user);

        presence.emitToStaff('user:registered', {
            id: user._id.toString(),
            userId: user._id.toString(),
            name: user.name,
            slug: user.slug,
        });

        const token = generateToken(user);
        setAuthCookie(res, token);

        return res.status(201).json({
            success: true,
            message: 'Account created successfully',
        });
    } catch (error) {
        console.error('Google auth error:', error);

        if (error.code === 11000) {
            return sendError(res, 409, 'SLUG_EXISTS', 'Username already taken');
        }

        return sendError(
            res,
            500,
            'GOOGLE_AUTH_ERROR',
            'Internal server error',
        );
    }
});

// ============================================================
// LINK GOOGLE TO THE LOGGED-IN ACCOUNT (recovery email only)
// Anes's decision 2026-12-31: no current password (like Activision:
// signed in, pick a Google account, it links immediately), and the
// Google email becomes the verified recovery email ONLY. It never
// becomes a sign-in method: googleId is never set here, even when
// the Google email matches the account email.
// ============================================================

router.post('/google/link', auth, async (req, res) => {
    try {
        const { credentialToken } = req.body || {};
        if (!credentialToken) {
            return sendError(res, 400, 'MISSING_GOOGLE_TOKEN', 'Missing token');
        }

        const payload = await verifyGoogleToken(credentialToken);

        if (!payload?.sub || !payload?.email) {
            return sendError(
                res,
                400,
                'INVALID_GOOGLE_PAYLOAD',
                'Invalid Google payload',
            );
        }

        if (payload.email_verified !== true) {
            return sendError(
                res,
                401,
                'EMAIL_NOT_VERIFIED',
                'Google email is not verified',
            );
        }

        const user = await User.findById(req.payload._id);
        if (!user) {
            return sendError(res, 404, 'USER_NOT_FOUND', 'User not found');
        }

        const googleEmail = payload.email.toLowerCase();

        // Recovery only: never set googleId, so this Google account
        // cannot sign in to this Safqa account.
        user.recoveryEmail = googleEmail;
        user.recoveryEmailVerified = true;
        user.pendingRecoveryEmail = undefined;
        user.recoveryVerificationToken = undefined;
        user.recoveryVerificationExpires = undefined;
        // Same address proven by Google also proves the account email.
        if (user.email === googleEmail) {
            user.emailVerified = true;
        }
        await user.save();

        return res.status(200).json({
            success: true,
            signInEnabled: false,
            recoveryEmail: googleEmail,
            message: 'Google email saved as verified recovery email',
        });
    } catch (error) {
        console.error('Google link error:', error);
        return sendError(
            res,
            500,
            'GOOGLE_LINK_ERROR',
            'Internal server error',
        );
    }
});

// ============================================================
// GET CURRENT USER
// ============================================================

router.get('/me', optionalAuth, async (req, res) => {
    // زائر أو لا توجد جلسة صالحة
    if (!req.payload?._id) {
        return res.status(200).json({
            success: true,
            user: null,
        });
    }

    try {
        const user = await User.findById(req.payload._id)
            .select('-password -pushTokens -activity -tokenVersion -resetPasswordToken -emailVerificationToken -recoveryVerificationToken')
            .lean();

        if (!user) return sendError(res, 404, 'USER_NOT_FOUND', 'User not found');

        if (
            user.accountStatus === 'disabled' ||
            user.permissions?.canLogin === false
        ) {
            return res.status(403).json({
                success: false,
                code: 'ACCOUNT_DISABLED',
                message: 'Account is disabled',
            });
        }

        user.status = presence.isOnline(user._id);

        return res.status(200).json({
            success: true,
            user,
        });
    } catch (error) {
        console.error('Get current user error:', error);

        return res.status(500).json({
            success: false,
            code: 'CURRENT_USER_ERROR',
            message: 'Internal server error',
        });
    }
});

// ============================================================
// GET ALL USERS (Admin / Moderator)
// ============================================================

router.get(
    '/',
    auth,
    requirePermission('canManageUsers'),
    requireRole('Admin', 'Moderator'),
    async (req, res) => {
        try {
            const users = await User.find().select('-password -pushTokens -resetPasswordToken -emailVerificationToken -recoveryVerificationToken -tokenVersion').lean();
            for (const listedUser of users) {
                listedUser.status = presence.isOnline(listedUser._id);
            }

            if (!users.length) {
                return sendError(res, 404, 'NO_USERS', 'No users found yet');
            }

            return res.status(200).json(users);
        } catch (error) {
            console.error('Get users error:', error);

            return sendError(
                res,
                500,
                'GET_USERS_ERROR',
                'Internal server error',
            );
        }
    },
);

// ============================================================
// PUBLIC CUSTOMER ROUTES
// ============================================================

router.get('/customer/:slug', async (req, res) => {
    try {
        const { slug } = req.params;

        const found = await User.findOne({ slug })
            .select('_id name slug image role status lastSeen createdAt phone email privacy')
            .lean();
        if (!found) {
            return sendError(res, 404, 'USER_NOT_FOUND', 'User not found');
        }

        // Phone/email are only public when the owner opted in.
        const { phone, email, privacy, ...user } = found;
        user.status = presence.isOnline(user._id);
        if (privacy?.showPhoneOnProfile) user.phone = phone;
        if (privacy?.showEmailOnProfile) user.email = email;

        return res.status(200).send(user);
    } catch (error) {
        console.error('Customer profile error:', error);
        return sendError(
            res,
            500,
            'CUSTOMER_PROFILE_ERROR',
            'Internal server error',
        );
    }
});

router.get('/customer/:slug/posts', async (req, res) => {
    try {
        const { slug } = req.params;

        const user = await User.findOne({ slug }).select('_id');

        if (!user) {
            return sendError(res, 404, 'USER_NOT_FOUND', 'User not found');
        }

        // Public profile: approved listings only.
        const posts = await Posts.find({
            seller: user._id,
            status: 'accepted',
        }).sort({ createdAt: -1 });

        return res.status(200).json({
            success: true,
            count: posts.length,
            posts,
        });
    } catch (error) {
        console.error('Customer posts error:', error);

        return sendError(
            res,
            500,
            'CUSTOMER_POSTS_ERROR',
            'Internal server error',
        );
    }
});

// ============================================================
// CHECK SLUG AVAILABILITY
// ============================================================

router.get('/check-slug/:slug', async (req, res) => {
    try {
        const { slug } = req.params;

        if (!/^[a-z0-9-]+$/.test(slug)) {
            return res.status(400).json({
                available: false,
                message: 'تنسيق اسم المستخدم غير صالح',
            });
        }

        if (slug.length < 3 || slug.length > 30) {
            return res.status(400).json({
                available: false,
                message: 'يجب أن يكون طول اسم المستخدم بين 3 و 30 حرفاً',
            });
        }

        const existingUser = await User.findOne({ slug }).select('_id');

        return res.status(200).json({
            available: !existingUser,
            message: existingUser ? 'اسم المستخدم محجوز' : 'اسم المستخدم متاح',
        });
    } catch (error) {
        console.error('Error checking slug:', error);

        return res.status(500).json({
            available: false,
            message: 'حدث خطأ أثناء التحقق من اسم المستخدم',
        });
    }
});

// ============================================================
// GET SINGLE USER
// ============================================================

router.get(
    '/:userId',
    auth,
    requirePermission('canUseAccount'),
    async (req, res) => {
        try {
            const { role, _id } = req.payload;
            const { userId } = req.params;

            if (
                _id !== userId &&
                role !== roleType.Admin &&
                role !== roleType.Moderator
            ) {
                return sendError(
                    res,
                    401,
                    'ACCESS_DENIED',
                    'You do not have permission to access this resource',
                );
            }

            const user = await User.findById(userId).select('-password -pushTokens -resetPasswordToken -emailVerificationToken -recoveryVerificationToken -tokenVersion').lean();
            if (!user) {
                return sendError(res, 404, 'USER_NOT_FOUND', 'User not found');
            }

            user.status = presence.isOnline(user._id);
            return res.status(200).send(user);
        } catch (error) {
            console.error('Get user error:', error);

            return sendError(
                res,
                500,
                'GET_USER_ERROR',
                'Internal server error',
            );
        }
    },
);

// ============================================================
// UPDATE USER ROLE (Admin only)
// Uses userId instead of userEmail
// ============================================================

router.patch('/role/:userId', auth, requirePermission('canManageRoles'), requireRole('Admin'), async (req, res) => {
    try {
        const { userId } = req.params;
        const { role } = req.body;

        // 1. Resolve target: ObjectId, or email as a fallback for
        // older clients that sent the email instead of the id.
        let targetId = userId;
        if (!mongoose.isValidObjectId(userId)) {
            const byEmail = await User.findOne({
                email: String(userId).toLowerCase(),
            }).select('_id').lean();
            if (!byEmail) {
                return sendError(res, 400, 'INVALID_USER_ID', 'Invalid user ID');
            }
            targetId = byEmail._id.toString();
        }

        // 2. Prevent changing own role
        if (targetId === req.currentUser._id.toString()) {
            return sendError(
                res,
                400,
                'CANNOT_CHANGE_SELF_ROLE',
                'You cannot change your own role',
            );
        }

        // 3. Validate role
        const allowedRoles = [
            roleType.Admin,
            roleType.Moderator,
            roleType.Client,
        ];

        if (!allowedRoles.includes(role)) {
            return sendError(res, 400, 'INVALID_ROLE', 'Invalid role value');
        }

        // 4. Update role and invalidate existing sessions, so a
        // demoted user does not keep a token claiming the old role.
        const user = await User.findByIdAndUpdate(
            targetId,
            {
                $set: { role },
                $inc: { tokenVersion: 1 },
            },
            {
                new: true,
                runValidators: true,
            },
        )
            .select('_id role')
            .lean();

        // 5. Check user existence
        if (!user) {
            return sendError(res, 404, 'USER_NOT_FOUND', 'User not found');
        }

        // 6. Notify staff and the affected user only, then
        // drop their sockets: tokenVersion was bumped, so the
        // old session (and its cached role) must end now.
        presence.emitToStaffAndUser(
            'user:roleChanged',
            { userId: user._id.toString(), role: user.role },
            user._id,
        );
        presence.disconnectUserSockets(user._id, 'role_changed');

        return res.status(200).json({
            success: true,
            message: 'User role updated successfully',
            user,
        });
    } catch (error) {
        console.error('Role update error:', error);

        return sendError(
            res,
            500,
            'ROLE_UPDATE_ERROR',
            'Internal server error',
        );
    }
});

// ============================================================
// COMPLETE USER DATA
// ============================================================

router.patch(
    '/compleate/:userId',
    auth,
    requirePermission('canUseAccount'),
    async (req, res) => {
        try {
            const { error } = completeUserSchema.validate(req.body);
            if (error) {
                return sendError(
                    res,
                    400,
                    'VALIDATION_ERROR',
                    error.details[0].message,
                );
            }

            const isAdmin = req.currentUser.role === roleType.Admin;
            const isSelf = req.params.userId === req.currentUser._id.toString();

            if (!isAdmin && !isSelf) {
                return sendError(res, 403, 'FORBIDDEN', 'Forbidden');
            }

            const updateData = {
                phone: {
                    phone_1: req.body.phone?.phone_1 || '',
                    phone_2: req.body.phone?.phone_2 || '',
                },
                image: {
                    url: req.body.image?.url || '',
                },
                address: {
                    city: req.body.address?.city || '',
                    street: req.body.address?.street || '',
                    houseNumber: req.body.address?.houseNumber || '',
                },
                gender: req.body.gender || '',
            };

            const user = await User.findByIdAndUpdate(
                req.params.userId,
                updateData,
                { new: true },
            )
                .select('-password -__v -pushTokens -resetPasswordToken -emailVerificationToken -recoveryVerificationToken -tokenVersion')
                .lean();

            if (!user) {
                return sendError(res, 404, 'USER_NOT_FOUND', 'User not found');
            }

            return res.status(200).send(user);
        } catch (error) {
            console.error('Complete profile error:', error);

            return sendError(
                res,
                500,
                'COMPLETE_PROFILE_ERROR',
                'Internal server error',
            );
        }
    },
);

// ============================================================
// EDIT USER PROFILE
// ============================================================

router.patch(
    '/edit-user/:userId',
    auth,
    requirePermission('canUseAccount'),
    async (req, res) => {
        try {
            const isSelf = req.params.userId === req.currentUser._id.toString();
            const isAdmin = req.currentUser.role === roleType.Admin;

            const { error } = editUserProfileSchema.validate(req.body);
            if (error) {
                return sendError(
                    res,
                    400,
                    'VALIDATION_ERROR',
                    error.details[0].message,
                );
            }

            if (!isAdmin && !isSelf) {
                return sendError(res, 403, 'FORBIDDEN', 'Forbidden');
            }

            const userExists = await User.findById(req.params.userId);
            if (!userExists) {
                return sendError(res, 404, 'USER_NOT_FOUND', 'User not found');
            }

            const updateData = {
                name: {
                    first: req.body.name?.first || '',
                    last: req.body.name?.last || '',
                },
                phone: {
                    phone_1: req.body.phone?.phone_1 || '',
                    phone_2: req.body.phone?.phone_2 || '',
                },
                personalEmail: req.body.personalEmail || '',
                image: {
                    url: req.body.image?.url || '',
                    alt: req.body.image?.alt || '',
                },
                address: {
                    city: req.body.address?.city || '',
                    street: req.body.address?.street || '',
                    houseNumber: req.body.address?.houseNumber || '',
                },
                gender: req.body.gender || '',
            };

            const user = await User.findByIdAndUpdate(
                req.params.userId,
                updateData,
                {
                    returnDocument: 'after',
                    runValidators: true,
                },
            )
                .select('-password -__v -pushTokens -resetPasswordToken -emailVerificationToken -recoveryVerificationToken -tokenVersion')
                .lean();

            // ✅ إصلاح: return قبل 500
            if (!user) {
                return sendError(
                    res,
                    500,
                    'EDIT_PROFILE_ERROR',
                    'Failed to update profile',
                );
            }

            return res.status(200).send(user);
        } catch (error) {
            console.error('Edit profile error:', error);

            return sendError(
                res,
                500,
                'EDIT_PROFILE_ERROR',
                'Internal server error',
            );
        }
    },
);

// ============================================================
// CHANGE PASSWORD
// ============================================================

router.patch(
    '/password/:userId',
    auth,
    requirePermission('canUseAccount'),
    async (req, res) => {
        try {
            const { userId } = req.params;
            const { newPassword, currentPassword } = req.body;
            const isAdmin = req.currentUser.role === roleType.Admin;
            const isSelf = req.currentUser._id.toString() === userId;

            // Same minimum as login/registration, so a password set
            // here can always be used to log in.
            if (!newPassword || newPassword.length < 8) {
                return sendError(
                    res,
                    400,
                    'WEAK_PASSWORD',
                    'Password must contain at least 8 characters',
                );
            }

            const user = await User.findById(userId).select('+password');
            if (!user) {
                return sendError(res, 404, 'USER_NOT_FOUND', 'User not found');
            }

            if (!isAdmin && !isSelf) {
                return sendError(
                    res,
                    403,
                    'FORBIDDEN',
                    'No permission to change password',
                );
            }

            // Changing your own password requires proving the current
            // one, so a stolen session alone cannot lock the owner out.
            // (Google-only accounts use the email reset flow instead.)
            if (
                isSelf &&
                (!currentPassword ||
                    !compareSync(currentPassword, user.password))
            ) {
                return sendError(
                    res,
                    403,
                    'CURRENT_PASSWORD_MISMATCH',
                    'Current password is incorrect',
                );
            }

            user.password = hashSync(newPassword, 10);
            // End every other session; the current one is re-issued
            // below when users change their own password.
            user.tokenVersion = (user.tokenVersion ?? 0) + 1;
            await user.save();

            if (isSelf) {
                setAuthCookie(res, generateToken(user));
            }

            // Every existing socket was authenticated with the
            // old tokenVersion: end them all (the current user
            // reconnects with the re-issued cookie).
            presence.disconnectUserSockets(user._id, 'password_changed');

            return res.status(200).json({
                success: true,
                message: 'Password updated successfully',
            });
        } catch (err) {
            console.error('Change password error:', err);

            return sendError(
                res,
                500,
                'PASSWORD_UPDATE_ERROR',
                'Internal server error',
            );
        }
    },
);

// ============================================================
// DELETE FULL ACCOUNT
// ============================================================

router.delete(
    '/:userId',
    auth,
    requirePermission('canUseAccount'),
    async (req, res) => {
        try {
            const isAdmin = req.currentUser.role === roleType.Admin;
            const isSelf = req.currentUser._id.toString() === req.params.userId;

            if (!isAdmin && !isSelf) {
                return sendError(
                    res,
                    401,
                    'UNAUTHORIZED',
                    'Unauthorized, Cannot make this change',
                );
            }

            const userId = req.params.userId;

            const user = await User.findById(userId);
            if (!user) {
                return sendError(res, 404, 'USER_NOT_FOUND', 'User not found');
            }

            // End live sockets and notify interested parties
            // while conversation partners still exist.
            await presence.markOffline(userId);
            presence.disconnectUserSockets(userId, 'account_deleted');

            // 1. messages
            const deletedMessages = await Message.deleteMany({
                $or: [{ from: userId }, { to: userId }],
            });

            // 2. posts
            const deletedPosts = await Posts.deleteMany({
                seller: userId,
            });

            // 3. blocks
            const deletedBlocks = await Block.deleteMany({
                $or: [{ blockerId: userId }, { blockedId: userId }],
            });

            // 4. user
            await User.findByIdAndDelete(userId);

            // logout cookie if self
            if (isSelf) {
                clearAuthCookie(res);
            }

            return res.status(200).json({
                success: true,
                message:
                    'User account, messages, posts and blocks deleted successfully',
                deletedMessages: deletedMessages.deletedCount,
                deletedPosts: deletedPosts.deletedCount,
                deletedBlocks: deletedBlocks.deletedCount,
            });
        } catch (error) {
            console.error('Delete account error:', error);

            return sendError(
                res,
                500,
                'DELETE_ACCOUNT_ERROR',
                'Internal server error',
            );
        }
    },
);

// ============================================================
// UPDATE STATUS (online / offline)
// ============================================================

router.patch(
    '/status/:userId',
    auth,
    requirePermission('canUseAccount'),
    async (req, res) => {
        try {
            const { userId } = req.params;
            const { status } = req.body;

            // authorization: self or admin
            const isSelf = req.currentUser._id.toString() === userId;
            const isAdmin = req.currentUser.role === roleType.Admin;

            if (!isSelf && !isAdmin) {
                return sendError(
                    res,
                    403,
                    'FORBIDDEN',
                    'You cannot change this user status',
                );
            }

            if (typeof status !== 'boolean') {
                return sendError(
                    res,
                    400,
                    'INVALID_STATUS',
                    'Status must be boolean',
                );
            }

            // Presence is derived from live sockets and cannot
            // be set by hand: this endpoint now just re-syncs
            // the DB mirror and re-notifies interested parties
            // (kept for older clients that still call it).
            const online = presence.isOnline(userId);
            const lastSeen = online ? undefined : new Date();

            const updatedUser = await User.findByIdAndUpdate(
                userId,
                {
                    $set: {
                        status: online,
                        ...(online ? {} : { lastSeen }),
                    },
                },
                { new: true },
            )
                .select('-password -pushTokens -resetPasswordToken -emailVerificationToken -recoveryVerificationToken -tokenVersion')
                .lean();

            if (!updatedUser) {
                return sendError(res, 404, 'USER_NOT_FOUND', 'User not found');
            }

            await presence.broadcastStatus(
                updatedUser._id,
                online,
                online ? null : lastSeen,
            );

            return res.status(200).send(updatedUser);
        } catch (error) {
            console.error('Status update error:', error);

            return sendError(
                res,
                500,
                'STATUS_UPDATE_ERROR',
                'Internal server error',
            );
        }
    },
);

// ============================================================
// ACCOUNT STATUS (Admin only)
// ============================================================

router.patch(
    '/account-status/:userId',
    auth,
    requirePermission('canManageUsers'),
    requireRole('Admin'),
    async (req, res) => {
        try {
            const { userId } = req.params;
            const { accountStatus } = req.body;

            if (!['active', 'disabled'].includes(accountStatus)) {
                return sendError(
                    res,
                    400,
                    'INVALID_ACCOUNT_STATUS',
                    'Invalid account status',
                );
            }

            // لا تسمح للـ Admin بتعطيل نفسه
            if (userId === req.currentUser._id.toString()) {
                return sendError(
                    res,
                    400,
                    'CANNOT_DISABLE_SELF',
                    'You cannot disable your own account',
                );
            }

            const update =
                accountStatus === 'disabled'
                    ? {
                          $set: {
                              accountStatus,
                              status: false,
                              lastSeen: new Date(),
                          },
                          // Invalidate every existing session; re-enabling
                          // the account must not resurrect old tokens.
                          $inc: { tokenVersion: 1 },
                      }
                    : { $set: { accountStatus } };

            const user = await User.findByIdAndUpdate(userId, update, {
                new: true,
                runValidators: true,
            })
                .select('-password -pushTokens -resetPasswordToken -emailVerificationToken -recoveryVerificationToken -tokenVersion')
                .lean();

            if (!user) {
                return sendError(res, 404, 'USER_NOT_FOUND', 'User not found');
            }

            presence.emitToStaffAndUser(
                'user:accountStatusChanged',
                {
                    userId: user._id.toString(),
                    accountStatus: user.accountStatus,
                },
                user._id,
            );

            if (accountStatus === 'disabled') {
                // Ends every live socket; the disconnect path
                // broadcasts offline + lastSeen to interested
                // parties (partners / subscribers / staff).
                presence.disconnectUserSockets(
                    user._id,
                    'account_disabled',
                );
            }

            return res.status(200).json({
                success: true,
                message:
                    accountStatus === 'disabled'
                        ? 'Account disabled successfully'
                        : 'Account activated successfully',
                user,
            });
        } catch (error) {
            console.error('Account status update error:', error);

            return sendError(
                res,
                500,
                'ACCOUNT_STATUS_UPDATE_ERROR',
                'Internal server error',
            );
        }
    },
);

// ============================================================
// PERMISSIONS (Admin only, one route per permission)
// ============================================================

router.patch(
    '/permissions/:userId/login',
    auth,
    setPermission('canLogin'),
    updateUserPermission,
);

router.patch(
    '/permissions/:userId/create-posts',
    auth,
    setPermission('canCreatePosts'),
    updateUserPermission,
);

router.patch(
    '/permissions/:userId/messages',
    auth,
    setPermission('canSendMessages'),
    updateUserPermission,
);

router.patch(
    '/permissions/:userId/offers',
    auth,
    setPermission('canSendOffers'),
    updateUserPermission,
);

router.patch(
    '/permissions/:userId/use-account',
    auth,
    setPermission('canUseAccount'),
    updateUserPermission,
);

router.patch(
    '/permissions/:userId/access-existing-data',
    auth,
    setPermission('canAccessExistingData'),
    updateUserPermission,
);


// Staff permission grants (Admin only via updateUserPermission)
for (const [path, perm] of [
    ['view-messages', 'canViewMessages'],
    ['view-message-audit-logs', 'canViewMessageAuditLogs'],
    ['manage-reports', 'canManageReports'],
    ['delete-reports', 'canDeleteReports'],
    ['review-posts', 'canReviewPosts'],
    ['manage-users', 'canManageUsers'],
    ['manage-roles', 'canManageRoles'],
    ['view-payments', 'canViewPayments'],
    ['manage-blog', 'canManageBlog'],
    ['send-broadcast', 'canSendBroadcast'],
    ['export-data', 'canExportData'],
]) {
    router.patch(`/permissions/:userId/${path}`, auth, setPermission(perm), updateUserPermission);
}

// ============================================================
// LOGOUT
// ✅ الآن يحوّل المستخدم offline إن كان التوكن صالحاً
// ============================================================

router.post('/logout', async (req, res) => {
    try {
        const token = req.cookies?.safqa_token;

        if (token && process.env.JWT_SECRET) {
            try {
                const decoded = Jwt.verify(token, process.env.JWT_SECRET, {
                    algorithms: ['HS256'],
                });

                // Revoke the token server-side too: clearing the
                // cookie alone left a copied token valid for 7 days.
                // This ends the user's sessions on all devices.
                const user = await User.findByIdAndUpdate(
                    decoded._id,
                    {
                        $set: { status: false, lastSeen: new Date() },
                        $inc: { tokenVersion: 1 },
                    },
                    { new: true },
                )
                    .select('-password -pushTokens -resetPasswordToken -emailVerificationToken -recoveryVerificationToken -tokenVersion')
                    .lean();

                if (user) {
                    // Drop every socket on every device; offline
                    // is broadcast to interested parties only.
                    presence.disconnectUserSockets(user._id, 'logout');
                }
            } catch (verifyError) {
                console.warn('Logout: token invalid, clearing cookie anyway');
            }
        }

        clearAuthCookie(res);

        return res.status(200).json({
            success: true,
            message: 'Logged out successfully',
        });
    } catch (error) {
        console.error('Logout error:', error);

        clearAuthCookie(res);

        return res.status(200).json({
            success: true,
            message: 'Logged out successfully',
        });
    }
});

module.exports = router;
