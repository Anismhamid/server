const Jwt = require('jsonwebtoken');
const User = require('../models/User');

const AUTH_COOKIE_NAME = 'safqa_token';

module.exports = async (req, res, next) => {
    const token = req.cookies?.[AUTH_COOKIE_NAME];

    if (!token) {
        req.payload = null;
        return next();
    }

    try {
        const payload = Jwt.verify(token, process.env.JWT_SECRET, {
            algorithms: ['HS256'],
        });

        if (!payload?._id) {
            req.payload = null;
            return next();
        }

        const user = await User.findById(payload._id)
            .select('_id tokenVersion role')
            .lean();

        if (!user) {
            req.payload = null;
            return next();
        }

        const tokenVersion = payload.tokenVersion ?? 0;
        const currentTokenVersion = user.tokenVersion ?? 0;

        if (tokenVersion !== currentTokenVersion) {
            req.payload = null;
            return next();
        }

        req.payload = payload;
        // Role from the DB, not the (possibly stale) JWT claim.
        req.currentUser = { _id: user._id, role: user.role };

        return next();
    } catch (error) {
        req.payload = null;
        return next();
    }
};
