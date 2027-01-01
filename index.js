// ==========index.js=============
require('dotenv').config({
    path: process.env.NODE_ENV === 'production' ? '.env.production' : '.env',
});
const mongoose = require('mongoose');
const { setServers } = require('node:dns/promises');
const { createServer } = require('http');
const { Server } = require('socket.io');
const Jwt = require('jsonwebtoken');
const chalk = require('chalk');
const expressRoutes = require('express-list-routes');

const app = require('./app');
const Users = require('./models/User');
const Block = require('./models/Block');
const presence = require('./sockets/presence');

// Cors origins from .env
const { isAllowedOrigin } = require('./config/allowOrigins');

setServers(['1.1.1.1', '8.8.8.8']);

const connectDB = require('./config/db');

// Create HTTP server
const httpServer = createServer(app);

// ======================================================
// SOCKET.IO SERVER
// ======================================================

const io = new Server(httpServer, {
    cors: {
        origin: (origin, callback) =>
            callback(null, isAllowedOrigin(origin)),
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
        credentials: true,
    },

    pingTimeout: 60000,
    pingInterval: 25000,

    connectionStateRecovery: {
        maxDisconnectionDuration: 2 * 60 * 1000,
        skipMiddlewares: false,
    },
});

// ======================================================
// SOCKET AUTHENTICATION
// ======================================================

const AUTH_COOKIE_NAME = process.env.AUTH_COOKIE_NAME || 'safqa_token';

function getCookieValue(cookieHeader, cookieName) {
    if (!cookieHeader) return null;

    const cookies = cookieHeader.split(';');

    for (const cookie of cookies) {
        const separatorIndex = cookie.indexOf('=');

        if (separatorIndex === -1) {
            continue;
        }

        const name = cookie.slice(0, separatorIndex).trim();

        if (name !== cookieName) {
            continue;
        }

        return decodeURIComponent(cookie.slice(separatorIndex + 1).trim());
    }

    return null;
}

io.use(async (socket, next) => {
    try {
        const cookieHeader = socket.handshake.headers.cookie;

        console.log('🍪 Socket cookie received:', Boolean(cookieHeader));

        const token = getCookieValue(cookieHeader, AUTH_COOKIE_NAME);

        console.log('🔐 Socket token received:', Boolean(token));

        if (!token) {
            return next(new Error('Authentication required'));
        }

        const payload = Jwt.verify(token, process.env.JWT_SECRET, {
            algorithms: ['HS256'],
        });

        if (!payload?._id) {
            return next(new Error('Invalid authentication payload'));
        }

        const user = await Users.findById(payload._id)
            .select('_id role accountStatus permissions tokenVersion')
            .lean();

        if (!user) {
            return next(new Error('User not found'));
        }

        const tokenVersion = payload.tokenVersion ?? 0;
        const currentTokenVersion = user.tokenVersion ?? 0;

        if (tokenVersion !== currentTokenVersion) {
            return next(new Error('Session invalidated'));
        }

        if (user.accountStatus === 'disabled') {
            return next(new Error('Account disabled'));
        }

        if (user.permissions?.canUseAccount === false) {
            return next(new Error('Account access disabled'));
        }

        if (user.permissions?.canLogin === false) {
            return next(new Error('Login permission disabled'));
        }

        // TODO: Consider adding more granular permission checks here
        socket.user = {
            _id: user._id.toString(),
            role: user.role,
            accountStatus: user.accountStatus,
            permissions: user.permissions,
        };

        console.log(`✅ Socket authenticated: ${user._id}`);

        next();
    } catch (error) {
        console.error('❌ Socket authentication error:', error.message);

        return next(new Error('Authentication required'));
    }
});

// ======================================================
// CONNECTED USERS
// ======================================================

presence.initPresence(io);

app.set('io', io);
// Back-compat handle: userId -> Set<socketId>, owned by presence.
app.set('connectedUsers', presence.socketsByUser);
app.set('presence', presence);

// ======================================================
// SOCKET CONNECTION
// ======================================================

io.on('connection', (socket) => {
    const userId = socket.user._id.toString();
    const role = socket.user.role;

    console.log(`🔌 Socket connected: ${userId} (${role})`);

    socket.join(userId);

    if (role === 'Admin' || role === 'Moderator') {
        socket.join('admins');
    }

    // Presence is derived from live sockets: online while at
    // least one tab/device is connected; the last disconnect
    // flips offline + lastSeen. Registration/login alone do
    // not mark a user online — connecting does.
    presence.registerSocket(socket);

    // ==================================================
    // Presence subscription: a client viewing a profile /
    // chat header can subscribe to specific users and gets
    // their current snapshot immediately, then updates.
    // (Conversation partners and staff are notified without
    // subscribing.)
    // ==================================================

    const presenceTargets = (payload = {}) => {
        if (typeof payload === 'string') payload = { userId: payload };
        if (Array.isArray(payload)) payload = { userIds: payload };
        const raw = Array.isArray(payload.userIds)
            ? payload.userIds
            : [payload.userId || payload.to].filter(Boolean);
        return [...new Set(raw.map(String))]
            .filter((id) => mongoose.isValidObjectId(id))
            .slice(0, 100);
    };

    socket.on('presence:subscribe', async (payload, ack) => {
        const targets = presenceTargets(payload);
        const snapshots = [];
        for (const targetId of targets) {
            socket.join(`presence:${targetId}`);
            try {
                snapshots.push(await presence.presenceSnapshot(targetId));
            } catch {
                snapshots.push({
                    userId: targetId,
                    status: presence.isOnline(targetId),
                    online: presence.isOnline(targetId),
                    lastSeen: null,
                });
            }
        }
        for (const snapshot of snapshots) {
            socket.emit('user:statusChanged', snapshot);
        }
        if (typeof ack === 'function') ack({ success: true, snapshots });
    });

    socket.on('presence:unsubscribe', (payload) => {
        for (const targetId of presenceTargets(payload)) {
            socket.leave(`presence:${targetId}`);
        }
    });

    // ==================================================
    // Active chat: the client reports which conversation
    // is open on this socket, so message push can be
    // suppressed while the recipient is looking at it.
    // Several aliases are accepted; payload may carry
    // withUserId / otherUserId / to / userId, or a roomId
    // of the form "<idA>_<idB>".
    // ==================================================

    const activeChatTarget = (payload = {}) => {
        if (typeof payload === 'string') return payload;
        if (Array.isArray(payload.activeChats) && payload.activeChats.length) {
            return payload.activeChats;
        }
        const direct =
            payload.activeChat ||
            payload.withUserId ||
            payload.otherUserId ||
            payload.to ||
            payload.userId;
        if (direct) return direct;
        if (typeof payload.roomId === 'string') {
            return payload.roomId
                .split('_')
                .find((part) => part && part !== userId);
        }
        return null;
    };

    const onChatOpen = (payload) => {
        presence.setActiveChat(socket, activeChatTarget(payload || {}));
    };
    const onChatClose = () => presence.setActiveChat(socket, null);

    socket.on('chat:open', onChatOpen);
    socket.on('conversation:open', onChatOpen);
    socket.on('activeChat:set', onChatOpen);
    socket.on('user:activeChat', onChatOpen);
    socket.on('chat:activeChat', onChatOpen);
    socket.on('activeChat', onChatOpen);
    socket.on('chat:close', onChatClose);
    socket.on('conversation:close', onChatClose);
    socket.on('activeChat:clear', onChatClose);

    // ==================================================
    // Typing — permission, block check, rate limited.
    // Block results are cached briefly per pair so typing
    // bursts do not hammer the database.
    // ==================================================

    const canSendTyping = () => {
        return (
            socket.user.permissions?.canSendMessages === true &&
            socket.user.permissions?.canUseAccount !== false
        );
    };

    const typingState = {
        lastTypingAt: 0,
        lastStopTypingAt: 0,
    };

    const handleTyping =
        (event, minIntervalMs) =>
        async ({ to, toUserId, otherUserId } = {}) => {
            to = to || toUserId || otherUserId;
            if (!canSendTyping()) return;
            if (!mongoose.isValidObjectId(to)) return;
            const targetId = to.toString();
            if (targetId === userId) return;

            const now = Date.now();
            const stateKey =
            event === 'user:typing' ? 'lastTypingAt' : 'lastStopTypingAt';
            if (now - typingState[stateKey] < minIntervalMs) return;
            typingState[stateKey] = now;

            if (await isBlockedCached(userId, targetId)) return;

            io.to(targetId).emit(event, { from: userId });
    };

    socket.on('user:typing', handleTyping('user:typing', 700));
    socket.on('user:stopTyping', handleTyping('user:stopTyping', 200));

    // ==================================================
    // IMPORTANT:
    // Do NOT handle message:seen here.
    //
    // REST PATCH /mark-as-seen/:fromUserId
    // is responsible for DB + Socket notification.
    // ==================================================

    socket.on('disconnect', (reason) => {
        console.log(`🔌 Socket disconnected: ${userId} - ${reason}`);
        // Only the last socket flips the user offline.
        presence.unregisterSocket(socket);
    });
});

// Short-lived block cache for typing checks.
const blockCache = new Map(); // "idA_idB" (sorted) -> { blocked, expiresAt }

async function isBlockedCached(userA, userB) {
    const key = [userA.toString(), userB.toString()].sort().join('_');
    const cached = blockCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.blocked;

    let blocked = false;
    try {
        blocked = Boolean(
            await Block.exists({
                $or: [
                    { blockerId: userA, blockedId: userB },
                    { blockerId: userB, blockedId: userA },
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
            }),
        );
    } catch (error) {
        console.error('Typing block check failed:', error.message);
        // Fail closed: do not relay typing on a lookup error.
        blocked = true;
    }

    if (blockCache.size > 1000) {
        const now = Date.now();
        for (const [cacheKey, entry] of blockCache) {
            if (entry.expiresAt <= now) blockCache.delete(cacheKey);
        }
    }
    blockCache.set(key, { blocked, expiresAt: Date.now() + 30000 });
    return blocked;
}

// ======================================================
// START SERVER
// ======================================================

const PORT = process.env.PORT || 8000;

(async () => {
    await connectDB();
    // No sockets survive a restart: clear stale online flags
    // before accepting connections.
    await presence.resetStalePresence().catch((error) =>
        console.error('Presence reset failed:', error.message),
    );
    httpServer.listen(PORT, '0.0.0.0', () =>
        console.log(chalk.greenBright(`Server running on port ${PORT}`)),
    );
})();

if (process.env.NODE_ENV === 'development') {
    console.log(chalk.bgWhite.red.bold('App is running in Development mode'));

    expressRoutes(app);
} else {
    console.log(chalk.bgWhiteBright.bold('App is running in Production mode'));
}
