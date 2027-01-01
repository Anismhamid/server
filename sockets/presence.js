// ======================================================
// Presence — single source of truth for online status.
//
// A user is online while at least one authenticated socket
// (tab / device) is connected. The DB `status` boolean is a
// mirror of that for existing readers, and `lastSeen` is set
// when the last socket goes away. Status changes are sent
// only to people with a reason to know: conversation
// partners, presence subscribers, staff, and the user
// themself — never broadcast to every connected client.
// ======================================================

const mongoose = require('mongoose');
const User = require('../models/User');
const Message = require('../models/Message');
const Block = require('../models/Block');

let io = null;

// userId (string) -> Set<socketId>
const socketsByUser = new Map();

function initPresence(ioInstance) {
    io = ioInstance;
}

function getIo() {
    return io;
}

function isOnline(userId) {
    if (!userId) return false;
    const sockets = socketsByUser.get(userId.toString());
    return Boolean(sockets && sockets.size > 0);
}

function onlineCount() {
    let count = 0;
    for (const sockets of socketsByUser.values()) {
        if (sockets.size > 0) count += 1;
    }
    return count;
}

function onlineUserIds() {
    return [...socketsByUser.entries()]
        .filter(([, sockets]) => sockets.size > 0)
        .map(([userId]) => userId);
}

// Users this person has exchanged messages with, minus anyone
// in an active block relationship with them (a blocked party
// should not keep receiving presence updates).
async function conversationPartnerIds(userId) {
    const id = userId.toString();
    const [sentTo, receivedFrom, blocks] = await Promise.all([
        Message.distinct('to', { from: id }),
        Message.distinct('from', { to: id }),
        Block.find({
            $or: [{ blockerId: id }, { blockedId: id }],
            $and: [
                {
                    $or: [
                        { isPermanent: true },
                        { expiresAt: null },
                        { expiresAt: { $gt: new Date() } },
                    ],
                },
            ],
        })
            .select('blockerId blockedId')
            .lean(),
    ]);

    const blockedIds = new Set(
        blocks.map((block) =>
            block.blockerId.toString() === id
                ? block.blockedId.toString()
                : block.blockerId.toString(),
        ),
    );

    return [...new Set([...sentTo, ...receivedFrom].map(String))].filter(
        (partnerId) => partnerId !== id && !blockedIds.has(partnerId),
    );
}

// Emit user:statusChanged to interested parties only:
// the user, staff, presence subscribers, conversation partners.
async function broadcastStatus(userId, status, lastSeen = null) {
    if (!io || !userId) return;
    const id = userId.toString();

    let partnerIds = [];
    try {
        partnerIds = await conversationPartnerIds(id);
    } catch (error) {
        console.error('Presence partner lookup failed:', error.message);
    }

    const rooms = [
        ...new Set([id, 'admins', `presence:${id}`, ...partnerIds]),
    ];

    io.to(rooms).emit('user:statusChanged', {
        userId: id,
        status,
        online: status,
        lastSeen: lastSeen ? new Date(lastSeen).toISOString() : null,
    });
}

async function markOnline(userId) {
    const id = userId.toString();
    try {
        await User.findByIdAndUpdate(id, { $set: { status: true } });
    } catch (error) {
        console.error('Presence markOnline failed:', error.message);
    }
    await broadcastStatus(id, true, null);
}

async function markOffline(userId, lastSeen = new Date()) {
    const id = userId.toString();
    try {
        await User.findByIdAndUpdate(id, {
            $set: { status: false, lastSeen },
        });
    } catch (error) {
        console.error('Presence markOffline failed:', error.message);
    }
    await broadcastStatus(id, false, lastSeen);
    return lastSeen;
}

// Returns true when this was the user's first socket
// (offline -> online transition).
function registerSocket(socket) {
    const userId = socket.user._id.toString();
    let sockets = socketsByUser.get(userId);
    if (!sockets) {
        sockets = new Set();
        socketsByUser.set(userId, sockets);
    }
    const wasOffline = sockets.size === 0;
    sockets.add(socket.id);
    if (wasOffline) {
        // Fire-and-forget: presence bookkeeping must not block
        // the connection handler.
        markOnline(userId).catch(() => undefined);
    }
    return wasOffline;
}

// Returns true when this was the user's last socket
// (online -> offline transition, sets lastSeen).
function unregisterSocket(socket) {
    const userId = socket.user._id.toString();
    const sockets = socketsByUser.get(userId);
    if (!sockets || !sockets.has(socket.id)) return false;
    sockets.delete(socket.id);
    if (sockets.size > 0) return false;
    socketsByUser.delete(userId);
    markOffline(userId).catch(() => undefined);
    return true;
}

// Central session revocation: drop every socket of a user.
// Called on disable, role change, permission revocation,
// logout, password change/reset (tokenVersion bumps) and
// account deletion. The disconnect handler performs the
// offline transition; with no live sockets we still mirror
// offline + lastSeen into the DB and notify interested parties.
function disconnectUserSockets(userId, reason = 'session_revoked') {
    if (!userId) return 0;
    const id = userId.toString();
    const socketIds = [...(socketsByUser.get(id) || [])];

    if (!io || socketIds.length === 0) {
        markOffline(id).catch(() => undefined);
        return 0;
    }

    let disconnected = 0;
    for (const socketId of socketIds) {
        const socket = io.sockets.sockets.get(socketId);
        if (socket) {
            socket.emit('session:revoked', { reason });
            socket.disconnect(true);
            disconnected += 1;
        } else {
            // Stale id with no live socket object: clean it up
            // here, the disconnect handler will not run for it.
            const sockets = socketsByUser.get(id);
            if (sockets) {
                sockets.delete(socketId);
                if (sockets.size === 0) {
                    socketsByUser.delete(id);
                    markOffline(id).catch(() => undefined);
                }
            }
        }
    }
    return disconnected;
}

// Staff room + the affected user only (replaces io.emit for
// login / logout / role / account-status / permission events).
function emitToStaffAndUser(event, data, userId) {
    if (!io) return false;
    const rooms = userId ? ['admins', userId.toString()] : ['admins'];
    io.to([...new Set(rooms)]).emit(event, data);
    return true;
}

function emitToStaff(event, data) {
    if (!io) return false;
    io.to('admins').emit(event, data);
    return true;
}

// ------------------------------------------------------
// Active chat tracking (for suppressing push while the
// recipient is already looking at the conversation).
// The client reports the open conversation on its socket;
// several event aliases are accepted in index.js and all
// funnel into setActiveChat.
// ------------------------------------------------------

function setActiveChat(socket, otherUserId) {
    if (!socket.data) socket.data = {};
    const ids = (Array.isArray(otherUserId) ? otherUserId : [otherUserId])
        .filter((id) => id && mongoose.isValidObjectId(id))
        .map(String);
    socket.data.activeChats = new Set(ids);
    socket.data.activeChatWith = ids.length ? ids[ids.length - 1] : null;
    return socket.data.activeChatWith;
}

function isViewingChat(userId, otherUserId) {
    if (!io || !userId || !otherUserId) return false;
    const socketIds = socketsByUser.get(userId.toString());
    if (!socketIds) return false;
    for (const socketId of socketIds) {
        const socket = io.sockets.sockets.get(socketId);
        if (
            socket?.data?.activeChatWith === otherUserId.toString() ||
            socket?.data?.activeChats?.has(otherUserId.toString())
        ) {
            return true;
        }
    }
    return false;
}

async function presenceSnapshot(userId) {
    const id = userId.toString();
    const online = isOnline(id);
    let lastSeen = null;
    if (!online) {
        const user = await User.findById(id).select('lastSeen').lean();
        lastSeen = user?.lastSeen
            ? new Date(user.lastSeen).toISOString()
            : null;
    }
    return { userId: id, status: online, online, lastSeen };
}

// After a restart no sockets exist, so any DB status=true is
// stale. Run once at startup before accepting connections.
async function resetStalePresence() {
    const result = await User.updateMany(
        { status: true },
        { $set: { status: false } },
    );
    if (result.modifiedCount > 0) {
        console.log(
            `Presence reset: ${result.modifiedCount} stale online flag(s) cleared`,
        );
    }
    return result.modifiedCount;
}

module.exports = {
    initPresence,
    getIo,
    socketsByUser,
    isOnline,
    onlineCount,
    onlineUserIds,
    broadcastStatus,
    markOnline,
    markOffline,
    registerSocket,
    unregisterSocket,
    disconnectUserSockets,
    emitToStaffAndUser,
    emitToStaff,
    setActiveChat,
    isViewingChat,
    presenceSnapshot,
    resetStalePresence,
};
