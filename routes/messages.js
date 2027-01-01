const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();

const auth = require('../middlewares/auth');
const { writeLimiter } = require('../middlewares/rateLimiter');

const Users = require('../models/User');
const Message = require('../models/Message');
const Block = require('../models/Block');
const Posts = require('../models/post');
const MessageAuditLog = require('../models/MessageAuditLog');

const { body, validationResult } = require('express-validator');

const firebase = require('../config/firebase');
const presence = require('../sockets/presence');

// Only public profile fields may ride along with a message.
// Never email / role / accountStatus.
const SAFE_USER_FIELDS = 'name image slug status lastSeen';

// DB status mirrors socket presence, but the live socket
// count is the truth if the two ever disagree.
function applyLivePresence(userObj) {
    if (userObj && userObj._id) {
        userObj.status = presence.isOnline(userObj._id);
    }
    return userObj;
}

const {
    requirePermission,
    requireRole,
} = require('../middlewares/userPermissions');

// ======================================================
// Message Permissions
// ======================================================

const messagePermissions = {
    Client: ['Client', 'Admin', 'Moderator'],
    Moderator: ['Client', 'Admin', 'Moderator'],
    Admin: ['Client', 'Moderator', 'Admin'],
};

function canSendMessage(fromRole, toRole) {
    return messagePermissions[fromRole]?.includes(toRole) || false;
}

// ======================================================
// Helpers
// ======================================================

function getClientIp(req) {
    const forwarded = req.headers['x-forwarded-for'];

    if (forwarded) {
        return forwarded.split(',')[0].trim();
    }

    return req.socket?.remoteAddress || null;
}

function getRoomId(userA, userB) {
    return [userA.toString(), userB.toString()].sort().join('_');
}

/**
 * Safely emit to a user's Socket.IO room.
 *
 * IMPORTANT:
 * The socket server must execute:
 *
 * socket.join(userId)
 *
 * when the user connects.
 */
function emitToUser(io, userId, event, data) {
    if (!io) {
        console.error(
            `❌ Cannot emit ${event}: Socket.IO instance unavailable`,
        );
        return false;
    }

    if (!userId) {
        console.error(`❌ Cannot emit ${event}: userId missing`);
        return false;
    }

    const room = userId.toString();

    io.to(room).emit(event, data);

    console.log(`📡 Socket event "${event}" → room=${room}`);

    return true;
}

// ======================================================
// Check Active Block Between Two Users
// ======================================================

async function isBlockedBetweenUsers(userA, userB) {
    const now = new Date();

    const block = await Block.findOne({
        $and: [
            {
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
            },
            {
                $or: [
                    {
                        isPermanent: true,
                    },
                    {
                        expiresAt: null,
                    },
                    {
                        expiresAt: {
                            $gt: now,
                        },
                    },
                ],
            },
        ],
    }).lean();

    return Boolean(block);
}

// ======================================================
// Send Message
// ======================================================

router.post(
    '/',
    writeLimiter,
    auth,
    requirePermission('canUseAccount'),
    requirePermission('canSendMessages'),

    [
        body('toUserId')
            .notEmpty()
            .isString()
            .withMessage('Recipient ID is required'),

        body('message')
            .optional()
            .isString()
            .isLength({
                max: 1000,
            })
            .withMessage('Message must be at most 1000 characters'),

        body('fileUrl').optional().isString().isLength({ max: 500 }),

        body('fileType').optional().isString().isLength({ max: 100 }),

        body('warning').optional().isBoolean(),

        body('isImportant').optional().isBoolean(),

        body('replyTo').optional().isString(),

        body('tempId').optional().isString().isLength({ max: 100 }),

        body('clientMessageId')
            .optional()
            .isString()
            .isLength({ min: 1, max: 100 }),

        body('postId').optional().isMongoId(),
    ],

    async (req, res) => {
        try {
            // ==================================================
            // Validation
            // ==================================================

            const errors = validationResult(req);

            if (!errors.isEmpty()) {
                return res.status(400).json({
                    success: false,
                    errors: errors.array(),
                });
            }

            const {
                toUserId,
                message = '',
                fileUrl,
                fileType,
                warning = false,
                isImportant = false,
                replyTo,
                tempId,
                postId,
            } = req.body;

            // Idempotency key: explicit clientMessageId, with
            // the older tempId accepted as the same key (the
            // client generates a unique tempId per send).
            const clientMessageId =
                req.body.clientMessageId || tempId || null;

            if (!message.trim() && !fileUrl) {
                return res.status(400).json({
                    success: false,
                    code: 'EMPTY_MESSAGE',
                    message: 'Message or file is required',
                });
            }

            // Attachments must be the sender's own Cloudinary upload
            // (signed via POST /images/sign type=message).
            if (fileUrl) {
                const allowedPrefix = `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/`;
                if (
                    !fileUrl.startsWith(allowedPrefix) ||
                    !fileUrl.includes(`/users/${req.payload._id}/messages/`)
                ) {
                    return res.status(403).json({
                        success: false,
                        code: 'INVALID_FILE_URL',
                        message: 'Invalid file',
                    });
                }
            }

            const fromUserId = req.payload._id;

            // Idempotent retry: the same clientMessageId from
            // the same sender returns the original message
            // without re-emitting or re-pushing.
            if (clientMessageId) {
                const existing = await Message.findOne({
                    from: fromUserId,
                    clientMessageId,
                })
                    .populate('from', SAFE_USER_FIELDS)
                    .populate('to', SAFE_USER_FIELDS)
                    .populate('replyTo', 'message from to')
                    .lean();
                if (existing) {
                    if (existing.to?._id?.toString() !== toUserId.toString()) {
                        return res.status(409).json({
                            success: false,
                            code: 'CLIENT_MESSAGE_ID_CONFLICT',
                            message:
                                'clientMessageId already used for another recipient',
                        });
                    }
                    applyLivePresence(existing.from);
                    applyLivePresence(existing.to);
                    return res.status(200).json({
                        success: true,
                        deduplicated: true,
                        message: {
                            ...existing,
                            ...(tempId ? { tempId } : {}),
                        },
                    });
                }
            }

            // ==================================================
            // Cannot message yourself
            // ==================================================

            if (fromUserId.toString() === toUserId.toString()) {
                return res.status(400).json({
                    success: false,
                    code: 'CANNOT_MESSAGE_SELF',
                    message: 'Cannot message yourself',
                });
            }

            // ==================================================
            // Get sender
            // ==================================================

            const fromUser = await Users.findById(fromUserId)
                .select(
                    '_id role accountStatus permissions pushTokens name firstName lastName',
                )
                .lean();

            if (!fromUser) {
                return res.status(401).json({
                    success: false,
                    code: 'SENDER_NOT_FOUND',
                    message: 'Sender account not found',
                });
            }

            const fromRole = fromUser.role;

            // ==================================================
            // Sender account status
            // ==================================================

            if (fromUser.accountStatus === 'disabled') {
                return res.status(403).json({
                    success: false,
                    code: 'ACCOUNT_DISABLED',
                    message: 'Your account is disabled',
                });
            }

            // ==================================================
            // Sender can use account
            // ==================================================

            if (fromUser.permissions?.canUseAccount === false) {
                return res.status(403).json({
                    success: false,
                    code: 'ACCOUNT_USAGE_DISABLED',
                    message: 'You cannot use your account',
                });
            }

            // ==================================================
            // Sender can send messages
            // ==================================================

            if (fromUser.permissions?.canSendMessages === false) {
                return res.status(403).json({
                    success: false,
                    code: 'MESSAGES_DISABLED',
                    message: 'You cannot send messages',
                });
            }

            // ==================================================
            // Get recipient
            // ==================================================

            const toUser = await Users.findById(toUserId)
                .select(
                    'role accountStatus permissions pushTokens name image status slug lastSeen',
                )
                .lean();

            if (!toUser) {
                return res.status(404).json({
                    success: false,
                    code: 'RECIPIENT_NOT_FOUND',
                    message: 'Recipient not found',
                });
            }

            // ==================================================
            // Recipient account status
            // ==================================================

            if (toUser.accountStatus === 'disabled') {
                return res.status(403).json({
                    success: false,
                    code: 'RECIPIENT_ACCOUNT_DISABLED',
                    message: 'Recipient account is disabled',
                });
            }

            // ==================================================
            // Recipient can use account
            // ==================================================

            if (toUser.permissions?.canUseAccount === false) {
                return res.status(403).json({
                    success: false,
                    code: 'RECIPIENT_ACCOUNT_USAGE_DISABLED',
                    message: 'Recipient cannot use the account',
                });
            }

            // ==================================================
            // Recipient messaging permission
            // ==================================================

            if (toUser.permissions?.canSendMessages === false) {
                return res.status(403).json({
                    success: false,
                    code: 'RECIPIENT_MESSAGES_DISABLED',
                    message: 'Recipient messaging access is disabled',
                });
            }

            // ==================================================
            // Block check
            // ==================================================

            const blocked = await isBlockedBetweenUsers(fromUserId, toUserId);

            if (blocked) {
                return res.status(403).json({
                    success: false,
                    code: 'USER_BLOCKED',
                    message: 'You cannot send messages to this user',
                });
            }

            // ==================================================
            // Role permission
            // ==================================================

            if (!canSendMessage(fromRole, toUser.role)) {
                return res.status(403).json({
                    success: false,
                    code: 'ROLE_MESSAGE_NOT_ALLOWED',
                    message: `Not allowed to send messages to ${toUser.role}`,
                });
            }

            // ==================================================
            // Room ID
            // ==================================================

            const roomId = getRoomId(fromUserId, toUserId);

            // replyTo must be a message in this same conversation,
            // otherwise its content would leak via populate.
            let validReplyTo = null;
            if (replyTo) {
                const parent = await Message.findOne({
                    _id: replyTo,
                    roomId,
                })
                    .select('_id')
                    .lean()
                    .catch(() => null);
                if (!parent) {
                    return res.status(400).json({
                        success: false,
                        code: 'INVALID_REPLY_TO',
                        message: 'Replied-to message not found',
                    });
                }
                validReplyTo = parent._id;
            }

            // ==================================================
            // Listing card (interest message)
            //
            // The client sends only postId; every displayed field
            // is derived here from the stored post so a sender
            // cannot spoof another listing's title/price/image.
            // The card is only allowed when messaging that post's
            // seller.
            // ==================================================

            let postCard;
            if (postId) {
                const post = await Posts.findById(postId)
                    .select(
                        'product_name category price priceFrom priceTo sale discount image seller status',
                    )
                    .populate('seller', 'slug')
                    .lean()
                    .catch(() => null);

                if (!post || post.seller?._id?.toString() !== toUserId.toString()) {
                    return res.status(400).json({
                        success: false,
                        code: 'INVALID_POST_CARD',
                        message: 'Listing card does not match recipient',
                    });
                }

                const finalPrice =
                    post.sale && post.discount > 0
                        ? Math.round(post.price * (1 - post.discount / 100))
                        : post.price;
                const slug = String(post.product_name || '')
                    .normalize('NFKC')
                    .toLowerCase()
                    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
                    .replace(/[^\p{L}\p{N}]+/gu, '-')
                    .replace(/^-+|-+$/g, '')
                    .slice(0, 60)
                    .replace(/-+$/g, '');
                const postSlug = slug ? `${slug}-${post._id}` : String(post._id);
                const sellerSlug = post.seller?.slug;

                postCard = {
                    postId: post._id,
                    title: post.product_name,
                    category: post.category,
                    ...(finalPrice > 0 ? { price: finalPrice } : {}),
                    ...(post.priceFrom > 0 ? { priceFrom: post.priceFrom } : {}),
                    ...(post.priceTo > 0 ? { priceTo: post.priceTo } : {}),
                    ...(post.image?.url ? { imageUrl: post.image.url } : {}),
                    urlPath:
                        sellerSlug && post.category
                            ? `/${encodeURIComponent(sellerSlug)}/posts/${encodeURIComponent(post.category)}/${encodeURIComponent(postSlug)}`
                            : `/posts/${encodeURIComponent(postSlug)}`,
                };
            }

            // ==================================================
            // Create message
            // ==================================================

            const newMessage = new Message({
                from: fromUserId,
                to: toUserId,
                message,
                fileUrl: fileUrl || undefined,
                fileType: fileType || undefined,
                warning,
                isImportant,
                replyTo: validReplyTo,
                ...(postCard ? { postCard } : {}),
                roomId,
                ...(clientMessageId ? { clientMessageId } : {}),

                // Message exists on server and is
                // delivered to the recipient transport.
                status: 'delivered',
            });

            try {
                await newMessage.save();
            } catch (saveError) {
                // Concurrent retry won the unique index race:
                // return the message that was actually stored.
                if (saveError.code === 11000 && clientMessageId) {
                    const existing = await Message.findOne({
                        from: fromUserId,
                        clientMessageId,
                    })
                        .populate('from', SAFE_USER_FIELDS)
                        .populate('to', SAFE_USER_FIELDS)
                        .populate('replyTo', 'message from to')
                        .lean();
                    if (existing) {
                        applyLivePresence(existing.from);
                        applyLivePresence(existing.to);
                        return res.status(200).json({
                            success: true,
                            deduplicated: true,
                            message: {
                                ...existing,
                                ...(tempId ? { tempId } : {}),
                            },
                        });
                    }
                }
                throw saveError;
            }

            // ==================================================
            // Populate message
            // ==================================================

            const populatedMessage = await Message.findById(newMessage._id)
                .populate('from', SAFE_USER_FIELDS)
                .populate('to', SAFE_USER_FIELDS)
                .populate('replyTo', 'message from to')
                .lean();

            if (!populatedMessage) {
                return res.status(500).json({
                    success: false,
                    code: 'MESSAGE_POPULATION_FAILED',
                    message: 'Failed to prepare message',
                });
            }

            applyLivePresence(populatedMessage.from);
            applyLivePresence(populatedMessage.to);

            const senderPayload = {
                ...populatedMessage,
                ...(tempId ? { tempId } : {}),
            };

            // ==================================================
            // Socket.IO first: the live broadcast must never
            // wait on push delivery.
            // ==================================================

            const io = req.app.get('io');

            if (!io) {
                console.error('❌ Socket.IO instance unavailable');
            } else {
                emitToUser(io, toUserId, 'message:received', populatedMessage);

                emitToUser(io, fromUserId, 'message:sent', senderPayload);

                // Unread for the recipient, excluding messages
                // they deleted from their side.
                const unreadCount = await Message.countDocuments({
                    to: toUserId,
                    from: fromUserId,
                    status: { $ne: 'seen' },
                    deletedFor: { $ne: toUserId },
                });

                emitToUser(io, toUserId, 'message:unreadCount', {
                    userId: fromUserId.toString(),
                    count: unreadCount,
                });
            }

            // ==================================================
            // Firebase push — fire-and-forget, generic preview
            // only (never the message text), and skipped while
            // the recipient is online looking at this chat.
            // ==================================================

            const recipientViewingChat =
                presence.isOnline(toUserId) &&
                presence.isViewingChat(toUserId, fromUserId);

            if (toUser.pushTokens?.length > 0 && !recipientViewingChat) {
                const senderName =
                    fromUser?.name?.first || 'مستخدم صفقة';
                const tokens = toUser.pushTokens;

                firebase.messaging
                    .sendEachForMulticast({
                        tokens,
                        notification: {
                            title: `رسالة جديدة من ${senderName}`,
                            body: fileUrl
                                ? 'أرسل لك مرفقاً في صفقة'
                                : 'لديك رسالة جديدة في صفقة',
                        },
                        data: {
                            type: 'chat',
                            messageId: String(newMessage._id),
                            senderId: String(fromUserId),
                        },
                        android: {
                            priority: 'high',
                            notification: {
                                channelId: 'chat',
                                sound: 'notification',
                            },
                        },
                    })
                    .then(async (response) => {
                        const invalidTokens = tokens.filter(
                            (_, index) => {
                                const code =
                                    response.responses[index]?.error?.code;
                                return (
                                    code ===
                                        'messaging/registration-token-not-registered' ||
                                    code ===
                                        'messaging/invalid-registration-token'
                                );
                            },
                        );
                        if (invalidTokens.length > 0) {
                            await Users.findByIdAndUpdate(toUserId, {
                                $pull: {
                                    pushTokens: { $in: invalidTokens },
                                },
                            });
                        }
                    })
                    .catch((error) =>
                        console.error('❌ FCM send error:', error.message),
                    );
            }

            // ==================================================
            // Response
            // ==================================================

            return res.status(201).json({
                success: true,
                message: senderPayload,
            });
        } catch (err) {
            console.error('❌ Send message error:', err);

            return res.status(500).json({
                success: false,
                code: 'INTERNAL_SERVER_ERROR',
                message: 'Failed to send message',
            });
        }
    },
);

// ======================================================
// Get Conversation
// ======================================================

router.get(
    '/conversation/:otherUserId',
    auth,
    requirePermission('canUseAccount'),
    requirePermission('canSendMessages'),

    async (req, res) => {
        try {
            const userId = req.payload._id;

            const otherUserId = req.params.otherUserId;

            // ==================================================
            // Block check
            // ==================================================

            const blocked = await isBlockedBetweenUsers(userId, otherUserId);

            if (blocked) {
                return res.status(403).json({
                    success: false,
                    code: 'USER_BLOCKED',
                    message: 'This conversation is blocked',
                });
            }

            // ==================================================
            // Pagination
            // ==================================================

            const limit = Math.min(
                Math.max(parseInt(req.query.limit) || 20, 1),
                100,
            );

            const skip = Math.max(parseInt(req.query.skip) || 0, 0);

            const roomId = getRoomId(userId, otherUserId);

            // ==================================================
            // Get messages
            // ==================================================

            const messages = await Message.find({
                roomId,
                deletedFor: { $ne: userId },
            })
                .sort({
                    createdAt: -1,
                })
                .skip(skip)
                .limit(limit)
                .populate('from', SAFE_USER_FIELDS)
                .populate('to', SAFE_USER_FIELDS)
                .lean();

            for (const msg of messages) {
                applyLivePresence(msg.from);
                applyLivePresence(msg.to);
            }

            // ==================================================
            // Unread count
            // ==================================================

            const unreadCount = await Message.countDocuments({
                to: userId,
                from: otherUserId,
                status: {
                    $ne: 'seen',
                },
                deletedFor: { $ne: userId },
            });

            // ==================================================
            // Chronological order
            // ==================================================

            const hasMore = messages.length === limit;

            const chronologicalMessages = [...messages].reverse();

            return res.json({
                success: true,
                messages: chronologicalMessages,
                hasMore,
                unreadCount,
            });
        } catch (err) {
            console.error('Get conversation error:', err);

            return res.status(500).json({
                success: false,
                code: 'INTERNAL_SERVER_ERROR',
                message: 'Failed to get conversation',
            });
        }
    },
);

// ======================================================
// Mark Messages As Seen
// ======================================================

router.patch(
    '/mark-as-seen/:fromUserId',
    auth,
    requirePermission('canUseAccount'),
    requirePermission('canSendMessages'),

    async (req, res) => {
        try {
            const toUserId = req.payload._id;

            const fromUserId = req.params.fromUserId;

            // ==================================================
            // Block check
            // ==================================================

            const blocked = await isBlockedBetweenUsers(toUserId, fromUserId);

            if (blocked) {
                return res.status(403).json({
                    success: false,
                    code: 'USER_BLOCKED',
                    message: 'This conversation is blocked',
                });
            }

            // ==================================================
            // Mark messages as seen
            // ==================================================

            const updateResult = await Message.updateMany(
                {
                    to: toUserId,
                    from: fromUserId,
                    status: {
                        $ne: 'seen',
                    },
                    deletedFor: { $ne: toUserId },
                },
                {
                    $set: {
                        status: 'seen',
                    },
                },
            );

            console.log(
                `👁️ Messages marked as seen: ${updateResult.modifiedCount}`,
            );

            // ==================================================
            // Socket.IO
            // ==================================================

            const io = req.app.get('io');

            const seenData = {
                from: toUserId.toString(),
                to: fromUserId.toString(),
            };

            if (io) {
                // Notify sender
                emitToUser(io, fromUserId, 'message:seen', seenData);

                // Notify current user's other devices
                emitToUser(io, toUserId, 'message:seen', seenData);
            } else {
                console.error(
                    '❌ Socket.IO instance unavailable in mark-as-seen',
                );
            }

            return res.status(200).json({
                success: true,
                modifiedCount: updateResult.modifiedCount,
            });
        } catch (err) {
            console.error('❌ Mark as seen error:', err);

            return res.status(500).json({
                success: false,
                code: 'INTERNAL_SERVER_ERROR',
                message: 'Error updating status',
            });
        }
    },
);

// ======================================================
// Get All Conversations
// ======================================================

router.get(
    '/conversations',
    auth,
    requirePermission('canUseAccount'),
    requirePermission('canSendMessages'),

    async (req, res) => {
        try {
            if (!req.payload || !req.payload._id) {
                return res.status(401).json({
                    success: false,
                    code: 'UNAUTHORIZED',
                    message: 'Unauthorized',
                });
            }

            const userId = req.payload._id.toString();

            // ==================================================
            // Active blocks
            // ==================================================

            const now = new Date();

            const blocks = await Block.find({
                $and: [
                    {
                        $or: [
                            {
                                blockerId: userId,
                            },
                            {
                                blockedId: userId,
                            },
                        ],
                    },
                    {
                        $or: [
                            {
                                isPermanent: true,
                            },
                            {
                                expiresAt: null,
                            },
                            {
                                expiresAt: {
                                    $gt: now,
                                },
                            },
                        ],
                    },
                ],
            }).lean();

            // ==================================================
            // Blocked user IDs
            // ==================================================

            const blockedUserIds = new Set(
                blocks.map((block) => {
                    const blockerId = block.blockerId.toString();

                    const blockedId = block.blockedId.toString();

                    return blockerId === userId ? blockedId : blockerId;
                }),
            );

            // ==================================================
            // Aggregate per conversation: latest message and
            // unread count only — never load the full history.
            // Messages deleted for this user are excluded, so
            // they neither surface nor count as unread.
            // ==================================================

            const userObjectId = new mongoose.Types.ObjectId(userId);
            const blockedObjectIds = [...blockedUserIds]
                .filter((id) => mongoose.isValidObjectId(id))
                .map((id) => new mongoose.Types.ObjectId(id));

            const rows = await Message.aggregate([
                {
                    $match: {
                        $or: [{ from: userObjectId }, { to: userObjectId }],
                        deletedFor: { $ne: userObjectId },
                    },
                },
                {
                    $addFields: {
                        otherUserId: {
                            $cond: [
                                { $eq: ['$from', userObjectId] },
                                '$to',
                                '$from',
                            ],
                        },
                    },
                },
                { $match: { otherUserId: { $nin: blockedObjectIds } } },
                { $sort: { createdAt: -1, _id: -1 } },
                {
                    $group: {
                        _id: '$otherUserId',
                        lastMessage: { $first: '$$ROOT' },
                        unreadCount: {
                            $sum: {
                                $cond: [
                                    {
                                        $and: [
                                            { $eq: ['$to', userObjectId] },
                                            { $ne: ['$status', 'seen'] },
                                        ],
                                    },
                                    1,
                                    0,
                                ],
                            },
                        },
                    },
                },
                { $sort: { 'lastMessage.createdAt': -1 } },
            ]);

            // Public profile fields for the partners (and self,
            // to keep lastMessage.from/to populated as before).
            const profileIds = [
                ...new Set([...rows.map((row) => String(row._id)), userId]),
            ];
            const profiles = await Users.find({ _id: { $in: profileIds } })
                .select(SAFE_USER_FIELDS)
                .lean();
            const profileById = new Map(
                profiles.map((profile) => [
                    String(profile._id),
                    applyLivePresence(profile),
                ]),
            );

            const conversations = rows
                .filter((row) => profileById.has(String(row._id)))
                .map((row) => {
                    const { otherUserId, ...lastMessage } = row.lastMessage;
                    lastMessage.from =
                        profileById.get(String(lastMessage.from)) ||
                        lastMessage.from;
                    lastMessage.to =
                        profileById.get(String(lastMessage.to)) ||
                        lastMessage.to;
                    return {
                        user: profileById.get(String(row._id)),
                        lastMessage,
                        unreadCount: row.unreadCount,
                    };
                });

            return res.json({
                success: true,
                conversations,
            });
        } catch (err) {
            console.error('Conversations error:', err);

            return res.status(500).json({
                success: false,
                code: 'INTERNAL_SERVER_ERROR',
                message: 'Failed to get conversations',
            });
        }
    },
);

// ======================================================
// ADMIN - VIEW ANY CONVERSATION
// ======================================================

router.post(
    '/admin/conversation',
    auth,
    requirePermission('canUseAccount'),
    requirePermission('canViewMessages'),
    requireRole('Admin', 'Moderator'),

    [
        body('user1Id')
            .notEmpty()
            .isString()
            .withMessage('First user ID is required'),

        body('user2Id')
            .notEmpty()
            .isString()
            .withMessage('Second user ID is required'),

        body('reason')
            .trim()
            .notEmpty()
            .isString()
            .isLength({
                min: 5,
                max: 1000,
            })
            .withMessage('A valid reason is required'),
    ],

    async (req, res) => {
        try {
            const errors = validationResult(req);

            if (!errors.isEmpty()) {
                return res.status(400).json({
                    success: false,
                    errors: errors.array(),
                });
            }

            const { user1Id, user2Id, reason } = req.body;

            const adminId = req.payload._id;

            // ==================================================
            // Cannot use same user
            // ==================================================

            if (user1Id.toString() === user2Id.toString()) {
                return res.status(400).json({
                    success: false,
                    code: 'SAME_USERS',
                    message: 'Users must be different',
                });
            }

            // ==================================================
            // Cannot investigate own conversation
            // ==================================================

            if (
                adminId.toString() === user1Id.toString() ||
                adminId.toString() === user2Id.toString()
            ) {
                return res.status(400).json({
                    success: false,
                    code: 'INVALID_INVESTIGATION',
                    message:
                        'You cannot use this endpoint for your own conversation',
                });
            }

            // ==================================================
            // Verify users
            // ==================================================

            const users = await Users.find({
                _id: {
                    $in: [user1Id, user2Id],
                },
            })
                .select('_id name role image status slug accountStatus')
                .lean();

            if (users.length !== 2) {
                return res.status(404).json({
                    success: false,
                    code: 'USERS_NOT_FOUND',
                    message: 'One or more users were not found',
                });
            }

            // ==================================================
            // Room ID
            // ==================================================

            const roomId = getRoomId(user1Id, user2Id);

            // ==================================================
            // Get conversation
            // ==================================================

            const messages = await Message.find({
                roomId,
            })
                .sort({
                    createdAt: 1,
                })
                .populate('from', SAFE_USER_FIELDS)
                .populate('to', SAFE_USER_FIELDS)
                .populate('replyTo', 'message from to createdAt')
                .lean();

            // ==================================================
            // Audit log
            // ==================================================

            await MessageAuditLog.create({
                admin: adminId,
                user1: user1Id,
                user2: user2Id,
                message: null,
                action: 'VIEW_CONVERSATION',
                reason,
                ip: getClientIp(req),
                userAgent: req.headers['user-agent'] || null,
            });

            return res.status(200).json({
                success: true,
                roomId,
                users,
                messages,
                totalMessages: messages.length,
            });
        } catch (error) {
            console.error('Admin view any conversation error:', error);

            return res.status(500).json({
                success: false,
                code: 'INTERNAL_SERVER_ERROR',
                message: 'Failed to retrieve conversation',
            });
        }
    },
);

// ======================================================
// Delete Conversation
// ======================================================

router.delete(
    '/conversation/:otherUserId',
    auth,
    requirePermission('canUseAccount'),
    requirePermission('canSendMessages'),

    async (req, res) => {
        try {
            const userId = req.payload._id;

            const otherUserId = req.params.otherUserId;

            // ==================================================
            // Cannot delete own conversation
            // ==================================================

            if (userId.toString() === otherUserId.toString()) {
                return res.status(400).json({
                    success: false,
                    code: 'INVALID_CONVERSATION',
                    message: 'Invalid conversation',
                });
            }

            // ==================================================
            // Verify other user
            // ==================================================

            const otherUser = await Users.findById(otherUserId)
                .select('_id')
                .lean();

            if (!otherUser) {
                return res.status(404).json({
                    success: false,
                    code: 'USER_NOT_FOUND',
                    message: 'User not found',
                });
            }

            // ==================================================
            // Room ID
            // ==================================================

            const roomId = getRoomId(userId, otherUserId);

            // ==================================================
            // Delete messages
            // ==================================================

            // Soft-delete for this user only; the other side keeps
            // their copy of the conversation.
            const result = await Message.updateMany(
                { roomId, deletedFor: { $ne: userId } },
                { $addToSet: { deletedFor: userId } },
            );

            // ==================================================
            // Socket.IO
            // ==================================================

            const io = req.app.get('io');

            const socketData = {
                conversationUserId: userId.toString(),

                otherUserId: otherUserId.toString(),

                roomId,

                deletedCount: result.modifiedCount,
            };

            if (io) {
                // Current user
                emitToUser(io, userId, 'conversation:deleted', socketData);

            }

            return res.status(200).json({
                success: true,
                deletedCount: result.modifiedCount,
                message: 'Conversation deleted successfully',
            });
        } catch (error) {
            console.error('Delete conversation error:', error);

            return res.status(500).json({
                success: false,
                code: 'INTERNAL_SERVER_ERROR',
                message: 'Failed to delete conversation',
            });
        }
    },
);

// ======================================================
// Edit Message
// ======================================================

router.patch(
    '/:messageId',
    auth,
    requirePermission('canUseAccount'),
    requirePermission('canSendMessages'),

    [
        body('message')
            .trim()
            .notEmpty()
            .isString()
            .isLength({
                min: 1,
                max: 1000,
            })
            .withMessage('Message must be between 1-1000 characters'),
    ],

    async (req, res) => {
        try {
            const errors = validationResult(req);

            if (!errors.isEmpty()) {
                return res.status(400).json({
                    success: false,
                    errors: errors.array(),
                });
            }

            const { messageId } = req.params;

            const { message } = req.body;

            const userId = req.payload._id;

            // ==================================================
            // Find message
            // ==================================================

            const existingMessage = await Message.findOne({
                _id: messageId,
                from: userId,
            });

            if (!existingMessage) {
                return res.status(404).json({
                    success: false,
                    code: 'MESSAGE_NOT_FOUND',
                    message: 'Message not found or access denied',
                });
            }

            // ==================================================
            // Prevent editing files
            // ==================================================

            if (existingMessage.fileUrl) {
                return res.status(400).json({
                    success: false,
                    code: 'FILE_MESSAGE_CANNOT_BE_EDITED',
                    message: 'File messages cannot be edited',
                });
            }

            // ==================================================
            // Update
            // ==================================================

            existingMessage.message = message;

            existingMessage.edited = true;

            existingMessage.editedAt = new Date();

            await existingMessage.save();

            // ==================================================
            // Populate
            // ==================================================

            const updatedMessage = await Message.findById(existingMessage._id)
                .populate('from', SAFE_USER_FIELDS)
                .populate('to', SAFE_USER_FIELDS)
                .populate('replyTo', 'message from to');

            if (!updatedMessage) {
                return res.status(500).json({
                    success: false,
                    code: 'MESSAGE_UPDATE_FAILED',
                    message: 'Failed to update message',
                });
            }

            // ==================================================
            // Socket.IO
            // ==================================================

            const io = req.app.get('io');

            const recipientId = existingMessage.to.toString();

            const senderId = existingMessage.from.toString();

            const socketData = {
                messageId: existingMessage._id.toString(),

                from: senderId,

                to: recipientId,

                message: updatedMessage.message,

                edited: true,

                editedAt: updatedMessage.editedAt,

                roomId: existingMessage.roomId,
            };

            if (io) {
                // Recipient
                emitToUser(io, recipientId, 'message:edited', socketData);

                // Sender's other devices
                emitToUser(io, senderId, 'message:edited', socketData);
            }

            return res.status(200).json({
                success: true,
                message: updatedMessage,
            });
        } catch (error) {
            console.error('Edit message error:', error);

            return res.status(500).json({
                success: false,
                code: 'INTERNAL_SERVER_ERROR',
                message: 'Failed to edit message',
            });
        }
    },
);

// ======================================================
// Delete Message
// ======================================================

router.delete(
    '/:messageId',
    auth,
    requirePermission('canUseAccount'),
    requirePermission('canSendMessages'),

    async (req, res) => {
        try {
            const { messageId } = req.params;

            const { _id: userId } = req.payload;

            // ==================================================
            // Find message
            // ==================================================

            const message = await Message.findOne({
                _id: messageId,
                from: userId,
            });

            if (!message) {
                return res.status(404).json({
                    success: false,
                    code: 'MESSAGE_NOT_FOUND',
                    message: 'Message not found or access denied',
                });
            }

            // ==================================================
            // Save data before deletion
            // ==================================================

            const recipientId = message.to.toString();

            const senderId = message.from.toString();

            const roomId = message.roomId;

            // ==================================================
            // Delete
            // ==================================================

            await Message.deleteOne({
                _id: messageId,
                from: userId,
            });

            // ==================================================
            // Socket.IO
            // ==================================================

            const io = req.app.get('io');

            const socketData = {
                messageId: messageId.toString(),

                from: senderId,

                to: recipientId,

                roomId,
            };

            if (io) {
                // Recipient
                emitToUser(io, recipientId, 'message:deleted', socketData);

                // Sender's other devices
                emitToUser(io, senderId, 'message:deleted', socketData);
            }

            return res.status(200).json({
                success: true,
                message: 'Message deleted successfully',
            });
        } catch (error) {
            console.error('Delete message error:', error);

            return res.status(500).json({
                success: false,
                code: 'INTERNAL_SERVER_ERROR',
                message: 'Internal server error',
            });
        }
    },
);

// ======================================================
// ADMIN - VIEW ONE MESSAGE
// ======================================================

router.post(
    '/admin/view/:messageId',
    auth,
    requirePermission('canUseAccount'),
    requirePermission('canViewMessages'),
    requireRole('Admin', 'Moderator'),

    [
        body('reason')
            .trim()
            .notEmpty()
            .isString()
            .isLength({
                min: 5,
                max: 1000,
            })
            .withMessage('A valid reason is required'),
    ],

    async (req, res) => {
        try {
            const errors = validationResult(req);

            if (!errors.isEmpty()) {
                return res.status(400).json({
                    success: false,
                    errors: errors.array(),
                });
            }

            const { messageId } = req.params;

            const { reason } = req.body;

            const message = await Message.findById(messageId)
                .populate('from', SAFE_USER_FIELDS)
                .populate('to', SAFE_USER_FIELDS)
                .populate('replyTo', 'message from to createdAt')
                .lean();

            if (!message) {
                return res.status(404).json({
                    success: false,
                    code: 'MESSAGE_NOT_FOUND',
                    message: 'Message not found',
                });
            }

            await MessageAuditLog.create({
                admin: req.payload._id,

                user1: message.from?._id || message.from,

                user2: message.to?._id || message.to,

                message: message._id,

                action: 'VIEW_MESSAGE',

                reason,

                ip: getClientIp(req),

                userAgent: req.headers['user-agent'] || null,
            });

            return res.status(200).json({
                success: true,
                message,
            });
        } catch (error) {
            console.error('Admin view message error:', error);

            return res.status(500).json({
                success: false,
                code: 'INTERNAL_SERVER_ERROR',
                message: 'Failed to retrieve message',
            });
        }
    },
);

// ======================================================
// ADMIN - SEARCH USERS
// ======================================================

router.get(
    '/admin/users/search',
    auth,
    requirePermission('canUseAccount'),
    requirePermission('canViewMessages'),
    requireRole('Admin', 'Moderator'),

    async (req, res) => {
        try {
            const search = String(req.query.search || '').trim();

            if (search.length < 2) {
                return res.json({
                    success: true,
                    users: [],
                });
            }

            // ==================================================
            // Escape regex safely
            // ==================================================

            const escapedSearch = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

            const regex = new RegExp(escapedSearch, 'i');

            // ==================================================
            // Search users
            // ==================================================

            const users = await Users.find({
                $or: [
                    {
                        email: regex,
                    },
                    {
                        'name.first': regex,
                    },
                    {
                        'name.last': regex,
                    },
                    {
                        slug: regex,
                    },
                ],
            })
                .select('_id name role image status slug accountStatus')
                .limit(20)
                .lean();

            return res.status(200).json({
                success: true,
                users,
            });
        } catch (error) {
            console.error('Admin user search error:', error);

            return res.status(500).json({
                success: false,
                code: 'USER_SEARCH_ERROR',
                message: 'Failed to search users',
            });
        }
    },
);

// ======================================================
// ADMIN - GET MESSAGE AUDIT LOGS
// ======================================================

router.get(
    '/admin/audit-logs',
    auth,
    requirePermission('canUseAccount'),
    requirePermission('canViewMessageAuditLogs'),
    requireRole('Admin'),

    async (req, res) => {
        try {
            const limit = Math.min(
                Math.max(parseInt(req.query.limit) || 50, 1),
                100,
            );

            const skip = Math.max(parseInt(req.query.skip) || 0, 0);

            const [logs, total] = await Promise.all([
                MessageAuditLog.find()
                    .sort({
                        createdAt: -1,
                    })
                    .skip(skip)
                    .limit(limit)
                    .populate('admin', 'name email role image slug')
                    .populate('user1', 'name image slug')
                    .populate('user2', 'name image slug')
                    .populate('message', 'from to roomId createdAt')
                    .lean(),

                MessageAuditLog.countDocuments(),
            ]);

            return res.status(200).json({
                success: true,

                logs,

                pagination: {
                    total,
                    limit,
                    skip,
                    hasMore: skip + logs.length < total,
                },
            });
        } catch (error) {
            console.error('Audit logs error:', error);

            return res.status(500).json({
                success: false,
                code: 'INTERNAL_SERVER_ERROR',
                message: 'Failed to retrieve audit logs',
            });
        }
    },
);

// ======================================================
// Export
// ======================================================

module.exports = router;
