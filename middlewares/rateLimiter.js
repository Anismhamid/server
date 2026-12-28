const {rateLimit} = require("express-rate-limit");

const limiter = rateLimit({
	windowMs: 24 * 60 * 60 * 1000,
	limit: 10000,
	standardHeaders: "draft-8",
	legacyHeaders: false,
});

const writeLimiter = rateLimit({
	windowMs: 15 * 60 * 1000,
	limit: 60,
	standardHeaders: "draft-8",
	legacyHeaders: false,
	message: { success: false, code: 'RATE_LIMITED', message: 'Too many requests, try again later' },
});

module.exports = {limiter, writeLimiter};