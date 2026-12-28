const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { sendEmail } = require('../utils/mailer');

const router = express.Router();

const contactLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    message: {
        success: false,
        code: 'RATE_LIMITED',
        message: 'Too many messages, try again later',
    },
});

const escapeHtml = (value) =>
    String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

router.post('/', contactLimiter, async (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const email =
        typeof req.body?.email === 'string' ? req.body.email.trim() : '';
    const message =
        typeof req.body?.message === 'string' ? req.body.message.trim() : '';

    if (
        name.length < 2 ||
        name.length > 80 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        email.length > 254 ||
        message.length < 10 ||
        message.length > 3000
    ) {
        return res.status(400).json({
            success: false,
            code: 'VALIDATION_ERROR',
            message: 'Invalid contact form fields',
        });
    }

    try {
        await sendEmail({
            to: process.env.CONTACT_EMAIL || process.env.EMAIL_FROM,
            subject: `Safqa contact form: ${name}`,
            html: `<p><strong>Name:</strong> ${escapeHtml(name)}</p><p><strong>Email:</strong> ${escapeHtml(email)}</p><p>${escapeHtml(message).replace(/\n/g, '<br>')}</p>`,
        });
        return res.status(200).json({ success: true });
    } catch (error) {
        console.error('Contact form error:', error.message);
        return res.status(500).json({
            success: false,
            code: 'CONTACT_ERROR',
            message: 'Could not send message',
        });
    }
});

module.exports = router;
