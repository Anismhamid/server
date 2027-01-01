const mongoose = require('mongoose');

const userSchema = new mongoose.Schema(
    {
        id: {
            type: String,
        },

        googleId: {
            type: String,
            unique: true,
            sparse: true,
        },

        name: {
            first: {
                type: String,
                required: true,
                minlength: 2,
                trim: true,
            },
            last: {
                type: String,
                required: true,
                minlength: 2,
                trim: true,
            },
        },

        slug: {
            type: String,
            trim: true,
        },

        phone: {
            phone_1: {
                type: String,
                required: true,
            },
            phone_2: {
                type: String,
            },
        },

        address: {
            city: {
                type: String,
            },
            street: {
                type: String,
            },
            houseNumber: {
                type: String,
            },
        },

        email: {
            type: String,
            required: true,
            unique: true,
            lowercase: true,
            trim: true,
            match: [/\S+@\S+\.\S+/, 'Please enter a valid email'],
        },

        personalEmail: {
            type: String,
            lowercase: true,
            trim: true,
            required: function () {
                return !this.googleId ;
            },
            match: [/\S+@\S+\.\S+/, 'Please enter a valid email'],
        },

        // True only when ownership of `email` was proven (Google
        // sign-in with a verified email, or an authenticated link).
        // Password registration does not verify the email, so those
        // accounts stay false and Google must not auto-link to them.
        emailVerified: {
            type: Boolean,
            default: false,
        },

        password: {
            type: String,
            required: true,
            minlength: 6,
            select: false,
        },

        gender: {
            type: String,
            enum: ['male', 'female'],
        },

        image: {
            url: {
                type: String,
            },
            alt: {
                type: String,
            },
        },

        role: {
            type: String,
            enum: ['Admin', 'Moderator', 'Client'],
            default: 'Client',
        },

        activity: {
            type: Array,
            default: [],
        },

        messageStatus: {
            type: String,
            default: 'unread',
        },

        terms: {
            type: String,
        },

        pushTokens: {
            type: [String],
            default: [],
        },

        resetPasswordToken: {
            type: String,
            select: false,
        },

        resetPasswordExpires: {
            type: Date,
            select: false,
        },

        emailVerificationToken: {
            type: String,
            select: false,
        },

        emailVerificationExpires: {
            type: Date,
            select: false,
        },

        // New address awaiting verification during an email change.
        // `email` only switches once the link sent here is opened.
        pendingEmail: {
            type: String,
            lowercase: true,
            trim: true,
            select: false,
        },

        // Optional recovery/contact address. May differ from the
        // account email; it only receives password-reset mail after
        // its own verification link is opened.
        recoveryEmail: {
            type: String,
            lowercase: true,
            trim: true,
            default: '',
        },
        recoveryEmailVerified: {
            type: Boolean,
            default: false,
        },
        pendingRecoveryEmail: {
            type: String,
            lowercase: true,
            trim: true,
            select: false,
        },
        recoveryVerificationToken: {
            type: String,
            select: false,
        },
        recoveryVerificationExpires: {
            type: Date,
            select: false,
        },

        privacy: {
            showPhoneOnProfile: { type: Boolean, default: false },
            showEmailOnProfile: { type: Boolean, default: false },
        },

        notificationPreferences: {
            emailMessages: { type: Boolean, default: true },
            emailOffers: { type: Boolean, default: true },
            // Marketing mail requires explicit opt-in (Israeli
            // anti-spam law, Communications Law s.30A): default off,
            // only turned on by the user in settings.
            emailPromotions: { type: Boolean, default: false },
        },

        tokenVersion: {
            type: Number,
            default: 0,
        },

        /*
        |--------------------------------------------------------------------------
        | ONLINE STATUS
        |--------------------------------------------------------------------------
        |
        | هذا ليس تعطيل الحساب.
        | فقط هل المستخدم متصل حالياً أم لا.
        |
        */

        status: {
            type: Boolean,
            default: false,
        },

        // آخر مرة كان فيها متصلاً (يُضبط عند انقطاع آخر socket)
        lastSeen: {
            type: Date,
            default: null,
        },

        /*
        |--------------------------------------------------------------------------
        | ACCOUNT STATUS
        |--------------------------------------------------------------------------
        |
        | active   = الحساب فعال
        | disabled = الحساب معطل
        |
        */

        accountStatus: {
            type: String,
            enum: ['active', 'disabled'],
            default: 'active',
            index: true,
        },

        /*
        |--------------------------------------------------------------------------
        | ACCOUNT PERMISSIONS
        |--------------------------------------------------------------------------
        |
        | كل عملية لها قيمة مستقلة في قاعدة البيانات.
        |
        */

        permissions: {
            canLogin: {
                type: Boolean,
                default: true,
            },

            canCreatePosts: {
                type: Boolean,
                default: true,
            },

            canSendMessages: {
                type: Boolean,
                default: true,
            },

            canSendOffers: {
                type: Boolean,
                default: true,
            },

            canUseAccount: {
                type: Boolean,
                default: true,
            },

            canAccessExistingData: {
                type: Boolean,
                default: true,
            },

            // ==========================================
            // Message investigation
            // ==========================================

            canViewMessages: {
                type: Boolean,
                default: false,
            },

            canViewMessageAuditLogs: {
                type: Boolean,
                default: false,
            },

            canManageReports: {
                type: Boolean,
                default: false,
            },

            canDeleteReports: {
                type: Boolean,
                default: false,
            },

            canReviewPosts: {
                type: Boolean,
                default: false,
            },

            canManageUsers: {
                type: Boolean,
                default: false,
            },

            canManageRoles: {
                type: Boolean,
                default: false,
            },

            canViewPayments: {
                type: Boolean,
                default: false,
            },

            canManageBlog: {
                type: Boolean,
                default: false,
            },

            canSendBroadcast: {
                type: Boolean,
                default: false,
            },

            canExportData: {
                type: Boolean,
                default: false,
            },

        },
        warningCount: {
            type: Number,
            default: 0,
        },
    },

    {
        timestamps: true,
    },
);

const User = mongoose.model('Users', userSchema);

module.exports = User;
