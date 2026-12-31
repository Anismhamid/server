const Jwt = require('jsonwebtoken');
const User = require('../models/User');

const AUTH_COOKIE_NAME = 'safqa_token';

module.exports = async (req, res, next) => {
    try {
        const token = req.cookies?.[AUTH_COOKIE_NAME];

        if (!token) {
            return res.status(401).json({
                success: false,
                code: 'UNAUTHORIZED',
                message: 'Authentication required',
            });
        }

        const payload = Jwt.verify(token, process.env.JWT_SECRET, {
            algorithms: ['HS256'],
        });

        if (!payload?._id) {
            throw new Error('Invalid authentication payload');
        }

        const user = await User.findById(payload._id)
            .select('_id tokenVersion role accountStatus permissions emailVerified recoveryEmailVerified')
            .lean();

        if (!user) {
            throw new Error('User not found');
        }

        const tokenVersion = payload.tokenVersion ?? 0;
        const currentTokenVersion = user.tokenVersion ?? 0;

        if (tokenVersion !== currentTokenVersion) {
            throw new Error('Session invalidated');
        }

        // A disabled account must stop working immediately on every
        // authenticated route, not only on routes that also use the
        // permission middleware.
        if (
            user.accountStatus === 'disabled' ||
            user.permissions?.canLogin === false ||
            user.permissions?.canUseAccount === false
        ) {
            return res.status(403).json({
                success: false,
                code: 'ACCOUNT_DISABLED',
                message: 'Account is disabled',
            });
        }

        req.payload = payload;
        req.currentUser = user;

        next();
    } catch (error) {
        console.error('Auth middleware error:', error.message);

        return res.status(401).json({
            success: false,
            code: 'INVALID_OR_EXPIRED_TOKEN',
            message: 'Invalid or expired session',
        });
    }
};
