const express = require('express');
const Posts = require('../models/post');

const router = express.Router();

const esc = (s = '') =>
    String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

// Share-preview HTML for crawlers (WhatsApp/Facebook/Twitter do not run JS,
// so the SPA's dynamic meta tags never reach them). Vercel rewrites bot
// requests for /posts/* here; humans keep getting the SPA.
router.get('/posts/:idOrSlug', async (req, res) => {
    const clientUrl = process.env.CLIENT_URL || 'https://client-qqq1.vercel.app';
    try {
        const raw = decodeURIComponent(req.params.idOrSlug || '');
        const idMatch = raw.match(/[a-f0-9]{24}/i);
        const post = idMatch
            ? await Posts.findOne({ _id: idMatch[0], status: 'accepted' })
                  .select('product_name description price image')
                  .lean()
            : null;

        const title = post
            ? `${post.product_name}${post.price ? ` - ₪${post.price}` : ''} | صفقة`
            : 'صفقة | بيع وشراء بين المستخدمين';
        const description = post
            ? (post.description || '').trim().slice(0, 160) ||
              `${post.product_name} على صفقة - بيع وشراء بأم الفحم والمنطقة`
            : 'صفقة - سوق إلكتروني من أم الفحم ولأهل المنطقة. بيع واشتري بدون وسيط وبدون عمولات.';
        const image = post?.image?.url || `${clientUrl}/d3.png`;
        const url = `${clientUrl}/posts/${encodeURIComponent(raw)}`;

        res.set('Content-Type', 'text/html; charset=utf-8');
        res.set('Cache-Control', 'public, max-age=300');
        return res.send(`<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta property="og:type" content="product">
<meta property="og:site_name" content="صفقة">
<meta property="og:locale" content="ar_AR">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:image" content="${esc(image)}">
<meta property="og:url" content="${esc(url)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
<meta name="twitter:image" content="${esc(image)}">
<link rel="canonical" href="${esc(url)}">
</head><body><h1>${esc(title)}</h1><p>${esc(description)}</p>
<p><a href="${esc(url)}">افتح الإعلان على صفقة</a></p></body></html>`);
    } catch (error) {
        console.error('OG preview error:', error);
        return res.status(500).send('error');
    }
});

module.exports = router;
