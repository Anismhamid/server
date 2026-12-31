const User = require('../models/User');

let messaging = null;
try {
    messaging = require('../config/firebase').messaging;
} catch (error) {
    console.warn('[push] Firebase unavailable:', error.message);
}

async function sendPushToUser(userId, { title, body, data = {} }) {
    if (!messaging) return;
    const user = await User.findById(userId).select('pushTokens').lean();
    const tokens = user?.pushTokens || [];
    if (!tokens.length) return;
    const response = await messaging.sendEachForMulticast({
        tokens,
        notification: { title, body },
        data,
    });
    const invalid = tokens.filter((_, i) => /not-registered|invalid-registration-token/.test(response.responses[i]?.error?.code || ''));
    if (invalid.length) {
        await User.findByIdAndUpdate(userId, { $pull: { pushTokens: { $in: invalid } } });
    }
}

module.exports = { sendPushToUser };
