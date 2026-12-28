// Pure helpers for market insights: text normalization, distances,
// price statistics and seller-trust scoring. No DB access here so the
// logic can be unit/smoke tested in isolation.

/**
 * Normalize Arabic / Hebrew / English text for comparison only.
 * - lowercases, strips Latin accents and Arabic/Hebrew diacritics
 * - unifies common Arabic letter variants (إأآٱ→ا, ى→ي, ة→ه, ؤ→و, ئ→ي)
 * - unifies Hebrew final letters (ךםןףץ → כמנפצ)
 * - replaces punctuation with spaces and collapses whitespace
 */
const normalizeText = (value) =>
    String(value ?? '')
        .normalize('NFKD')
        .toLocaleLowerCase()
        // Latin combining accents + Arabic harakat + Hebrew niqqud
        .replace(/[\u0300-\u036f\u064b-\u065f\u0670\u0591-\u05c7]/g, '')
        .replace(/[إأآٱ]/g, 'ا')
        .replace(/ى/g, 'ي')
        .replace(/ة/g, 'ه')
        .replace(/ؤ/g, 'و')
        .replace(/ئ/g, 'ي')
        .replace(/ـ/g, '')
        .replace(/ך/g, 'כ')
        .replace(/ם/g, 'מ')
        .replace(/ן/g, 'נ')
        .replace(/ף/g, 'פ')
        .replace(/ץ/g, 'צ')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();

const tokenize = (value) => {
    const normalized = normalizeText(value);
    return normalized ? normalized.split(' ').filter(Boolean) : [];
};

/**
 * Multi-keyword AND matching: every token of `keyword` must appear
 * (as a substring, after normalization) in the searchable text.
 * A single token keeps the previous substring behaviour.
 */
const keywordMatches = (keyword, searchableText) => {
    const tokens = tokenize(keyword);
    if (!tokens.length) return true;
    const haystack = ` ${normalizeText(searchableText)} `;
    return tokens.every((token) => haystack.includes(token));
};

const escapeRegex = (value) =>
    String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const round2 = (value) =>
    value == null || !Number.isFinite(Number(value))
        ? null
        : Math.round(Number(value) * 100) / 100;

// ------------------------------------------------------------------
// Approximate city coordinates (city centres only, never addresses).
// Focus: Umm al-Fahm, Wadi Ara and the surrounding region, plus the
// larger nearby cities listings commonly come from.
// ------------------------------------------------------------------
const CITY_COORDINATES = [
    { name: 'أم الفحم', lat: 32.519, lng: 35.152, aliases: ['أم الفحم', 'ام الفحم', 'אום אל-פחם', 'אום אל פחם', 'Umm al-Fahm', 'Um al Fahm'] },
    { name: 'عرعرة', lat: 32.492, lng: 35.061, aliases: ['عرعرة', 'ערערה', "Ar'ara", 'Arara'] },
    { name: 'كفر قرع', lat: 32.496, lng: 35.009, aliases: ['كفر قرع', 'כפר קרע', 'Kafr Qara'] },
    { name: 'باقة الغربية', lat: 32.418, lng: 35.037, aliases: ['باقة الغربية', 'باقه الغربيه', 'באקה אל-גרבייה', 'באקה אל גרבייה', 'Baqa al-Gharbiyye'] },
    { name: 'جت', lat: 32.385, lng: 35.038, aliases: ['جت', 'גת', 'Jatt'] },
    { name: 'برطعة', lat: 32.456, lng: 35.124, aliases: ['برطعة', 'ברטעה', "Barta'a", 'Bartaa'] },
    { name: 'معاوية', lat: 32.545, lng: 35.123, aliases: ['معاوية', 'מועאוויה', 'Muawiya'] },
    { name: 'مصمص', lat: 32.53, lng: 35.103, aliases: ['مصمص', 'מוסמוס', 'Musmus'] },
    { name: 'زلفة', lat: 32.542, lng: 35.096, aliases: ['زلفة', 'זלפה', 'Zalafa'] },
    { name: 'سالم', lat: 32.538, lng: 35.13, aliases: ['سالم', 'סאלם', 'Salem'] },
    { name: 'المشيرفة', lat: 32.523, lng: 35.082, aliases: ['المشيرفة', 'مشيرفة', 'מושיירפה', 'Mushayrifa'] },
    { name: 'عين السهلة', lat: 32.478, lng: 35.09, aliases: ['عين السهلة', 'עין א-סהלה', 'Ein as-Sahla'] },
    { name: 'معاليه عيرون', lat: 32.532, lng: 35.103, aliases: ['معاليه عيرون', 'מעלה עירון', "Ma'ale Iron"] },
    { name: 'طلعة عارة', lat: 32.505, lng: 35.085, aliases: ['طلعة عارة', 'وادي عارة', 'ואדי עארה', 'Wadi Ara'] },
    { name: 'العفولة', lat: 32.609, lng: 35.289, aliases: ['العفولة', 'عفولة', 'עפולה', 'Afula'] },
    { name: 'الناصرة', lat: 32.702, lng: 35.298, aliases: ['الناصرة', 'ناصرة', 'נצרת', 'Nazareth'] },
    { name: 'حيفا', lat: 32.794, lng: 34.989, aliases: ['حيفا', 'חיפה', 'Haifa'] },
    { name: 'جنين', lat: 32.461, lng: 35.3, aliases: ['جنين', 'גנין', 'Jenin'] },
    { name: 'طولكرم', lat: 32.311, lng: 35.028, aliases: ['طولكرم', 'טול כרם', 'Tulkarm'] },
    { name: 'الخضيرة', lat: 32.434, lng: 34.919, aliases: ['الخضيرة', 'خضيرة', 'חדרה', 'Hadera'] },
    { name: 'بردس حنا', lat: 32.473, lng: 34.969, aliases: ['بردس حنا', 'פרדס חנה', 'Pardes Hanna'] },
    { name: 'زخرون يعقوب', lat: 32.573, lng: 34.953, aliases: ['زخرون يعقوب', 'זכרון יעקב', 'Zikhron Yaakov'] },
    { name: 'يوكنعام', lat: 32.659, lng: 35.11, aliases: ['يوكنعام', 'יקנעם', 'Yokneam'] },
    { name: 'الطيبة', lat: 32.266, lng: 35.009, aliases: ['الطيبة', 'طيبة', 'טייבה', 'Taibe', 'Tayibe'] },
    { name: 'الطيرة', lat: 32.233, lng: 34.95, aliases: ['الطيرة', 'طيرة', 'טירה', 'Tira'] },
    { name: 'قلنسوة', lat: 32.287, lng: 34.983, aliases: ['قلنسوة', 'קלנסווה', 'Qalansawe'] },
    { name: 'كفر قاسم', lat: 32.114, lng: 34.976, aliases: ['كفر قاسم', 'כפר קאסם', 'Kafr Qasim'] },
    { name: 'شفاعمرو', lat: 32.806, lng: 35.17, aliases: ['شفاعمرو', 'שפרעם', 'Shfaram'] },
    { name: 'طمرة', lat: 32.853, lng: 35.196, aliases: ['طمرة', 'טמרה', 'Tamra'] },
    { name: 'سخنين', lat: 32.864, lng: 35.308, aliases: ['سخنين', 'סחנין', 'Sakhnin'] },
    { name: 'عرابة', lat: 32.851, lng: 35.339, aliases: ['عرابة', 'עראבה', 'Arraba'] },
    { name: 'عكا', lat: 32.927, lng: 35.082, aliases: ['عكا', 'עכו', 'Acre', 'Akko'] },
    { name: 'تل أبيب', lat: 32.085, lng: 34.782, aliases: ['تل أبيب', 'תל אביב', 'Tel Aviv'] },
    { name: 'القدس', lat: 31.768, lng: 35.214, aliases: ['القدس', 'ירושלים', 'Jerusalem'] },
    { name: 'نابلس', lat: 32.221, lng: 35.254, aliases: ['نابلس', 'שכם', 'Nablus'] },
    { name: 'رام الله', lat: 31.903, lng: 35.203, aliases: ['رام الله', 'רמאללה', 'Ramallah'] },
];

// Longest alias first so e.g. "باقة الغربية" wins over a shorter match.
const CITY_ALIAS_INDEX = CITY_COORDINATES.flatMap((city) =>
    city.aliases.map((alias) => ({ city, normalized: normalizeText(alias) })),
)
    .filter((entry) => entry.normalized)
    .sort((a, b) => b.normalized.length - a.normalized.length);

/** Resolve a free-text location to a known approximate city centre. */
const findCity = (location) => {
    const normalized = normalizeText(location);
    if (!normalized) return null;

    const exact = CITY_ALIAS_INDEX.find(
        (entry) => entry.normalized === normalized,
    );
    if (exact) return exact.city;

    const contained = CITY_ALIAS_INDEX.find(
        (entry) =>
            entry.normalized.length >= 3 &&
            (normalized.includes(entry.normalized) ||
                entry.normalized.includes(normalized)),
    );
    return contained ? contained.city : null;
};

const haversineKm = (a, b) => {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const h =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(a.lat)) *
            Math.cos(toRad(b.lat)) *
            Math.sin(dLng / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
};

// ------------------------------------------------------------------
// Price statistics
// ------------------------------------------------------------------
const percentile = (sorted, p) => {
    if (!sorted.length) return null;
    if (sorted.length === 1) return sorted[0];
    const rank = (p / 100) * (sorted.length - 1);
    const low = Math.floor(rank);
    const high = Math.ceil(rank);
    if (low === high) return sorted[low];
    return sorted[low] + (sorted[high] - sorted[low]) * (rank - low);
};

const priceStats = (prices) => {
    const sorted = (Array.isArray(prices) ? prices : [])
        .map(Number)
        .filter((price) => Number.isFinite(price) && price > 0)
        .sort((a, b) => a - b);

    if (!sorted.length) {
        return {
            sampleCount: 0,
            average: null,
            median: null,
            min: null,
            max: null,
            p25: null,
            p75: null,
        };
    }

    // Trim IQR outliers (test/junk prices) before averaging so one
    // absurd listing cannot skew the suggested range.
    let used = sorted;
    if (sorted.length >= 8) {
        const q1 = percentile(sorted, 25);
        const q3 = percentile(sorted, 75);
        const iqr = q3 - q1;
        if (iqr > 0) {
            const trimmed = sorted.filter(
                (price) => price >= q1 - 1.5 * iqr && price <= q3 + 1.5 * iqr,
            );
            if (trimmed.length >= 4) used = trimmed;
        }
    }
    const sum = used.reduce((total, price) => total + price, 0);
    return {
        sampleCount: sorted.length,
        trimmedCount: sorted.length - used.length,
        average: round2(sum / used.length),
        median: round2(percentile(used, 50)),
        min: round2(used[0]),
        max: round2(used[used.length - 1]),
        p25: round2(percentile(used, 25)),
        p75: round2(percentile(used, 75)),
    };
};

// ------------------------------------------------------------------
// Seller response behaviour from message timestamps.
// A "thread" is one roomId. The first incoming message since the
// seller last replied starts the clock; the seller's next outgoing
// message in that room is the response. Only counts are returned,
// never message content.
// ------------------------------------------------------------------
const responseStats = (messages, userId) => {
    const sellerId = String(userId);
    const byRoom = new Map();

    for (const message of Array.isArray(messages) ? messages : []) {
        const roomId = String(message.roomId || '');
        const createdAt = new Date(message.createdAt).getTime();
        if (!roomId || !Number.isFinite(createdAt)) continue;
        if (!byRoom.has(roomId)) byRoom.set(roomId, []);
        byRoom.get(roomId).push({
            from: String(message.from),
            to: String(message.to),
            createdAt,
        });
    }

    let threadsWithIncoming = 0;
    let threadsResponded = 0;
    const responseMinutes = [];
    const MAX_RESPONSE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

    for (const roomMessages of byRoom.values()) {
        roomMessages.sort((a, b) => a.createdAt - b.createdAt);
        let pendingSince = null;
        let countedThread = false;
        let countedResponse = false;

        for (const message of roomMessages) {
            if (message.to === sellerId && message.from !== sellerId) {
                if (pendingSince == null) pendingSince = message.createdAt;
                if (!countedThread) {
                    threadsWithIncoming += 1;
                    countedThread = true;
                }
            } else if (message.from === sellerId && pendingSince != null) {
                const diffMs = message.createdAt - pendingSince;
                if (diffMs >= 0 && diffMs <= MAX_RESPONSE_WINDOW_MS) {
                    responseMinutes.push(diffMs / 60000);
                    if (!countedResponse) {
                        threadsResponded += 1;
                        countedResponse = true;
                    }
                }
                pendingSince = null;
            }
        }
    }

    if (!threadsWithIncoming) {
        return {
            responseRate: null,
            medianResponseMinutes: null,
            responseSampleCount: 0,
        };
    }

    const sorted = [...responseMinutes].sort((a, b) => a - b);
    return {
        responseRate: round2(threadsResponded / threadsWithIncoming),
        medianResponseMinutes: sorted.length
            ? round2(percentile(sorted, 50))
            : null,
        responseSampleCount: threadsWithIncoming,
    };
};

// ------------------------------------------------------------------
// Trust score (0-100). Activity/reputation signal only; this is NOT
// identity verification and must not be presented as such.
// Weights: ratings 35, sold listings 20, listing history 10,
// account age 15, responsiveness 20.
// ------------------------------------------------------------------
const computeTrust = ({
    ratingAverage = null,
    ratingCount = 0,
    activeListings = 0,
    soldListings = 0,
    totalListings = 0,
    accountAgeDays = 0,
    responseRate = null,
    medianResponseMinutes = null,
    responseSampleCount = 0,
} = {}) => {
    const reasons = [];
    let score = 0;

    if (ratingCount > 0 && ratingAverage != null) {
        const confidence = 0.5 + 0.5 * Math.min(1, ratingCount / 10);
        score += (Math.min(5, Math.max(0, ratingAverage)) / 5) * 35 * confidence;
        if (ratingAverage >= 4.5 && ratingCount >= 3) {
            reasons.push('تقييمات عالية من المشترين');
        } else if (ratingAverage >= 4) {
            reasons.push('تقييمات إيجابية من المشترين');
        }
    }

    score += (Math.min(soldListings, 10) / 10) * 20;
    if (soldListings >= 5) reasons.push('أتمّ عدة عمليات بيع على صفقة');
    else if (soldListings >= 1) reasons.push('أتمّ عملية بيع على الأقل على صفقة');

    score += (Math.min(totalListings, 10) / 10) * 10;
    if (activeListings >= 3) reasons.push('لديه إعلانات نشطة حالياً');

    score += (Math.min(Math.max(accountAgeDays, 0), 365) / 365) * 15;
    if (accountAgeDays >= 365) reasons.push('عضو منذ أكثر من سنة');
    else if (accountAgeDays >= 90) reasons.push('عضو منذ أكثر من 3 أشهر');

    if (responseSampleCount > 0 && responseRate != null) {
        score += Math.min(1, Math.max(0, responseRate)) * 10;
        if (medianResponseMinutes != null) {
            if (medianResponseMinutes <= 60) score += 10;
            else if (medianResponseMinutes <= 360) score += 7;
            else if (medianResponseMinutes <= 1440) score += 4;
            else score += 1;
        }
        if (responseRate >= 0.8 && medianResponseMinutes != null && medianResponseMinutes <= 360) {
            reasons.push('يرد عادةً بسرعة على الرسائل');
        }
    }

    score = Math.round(Math.min(100, Math.max(0, score)));

    let level = 'new';
    if (score >= 75 && ratingCount >= 3) level = 'highly_trusted';
    else if (score >= 50) level = 'trusted';

    if (!reasons.length) {
        reasons.push('حساب جديد أو نشاطه على صفقة ما زال محدوداً');
    }

    return {
        score,
        level,
        isTrusted: level !== 'new',
        reasons,
    };
};

/** Whitelist of post fields that are safe to expose publicly. */
const sanitizePost = (post) => {
    if (!post || typeof post !== 'object') return null;

    const seller =
        post.seller && typeof post.seller === 'object' && post.seller._id
            ? {
                  _id: post.seller._id,
                  name: post.seller.name,
                  slug: post.seller.slug || null,
                  image: post.seller.image || null,
              }
            : post.seller || null;

    return {
        _id: post._id,
        product_name: post.product_name,
        category: post.category,
        subcategory: post.subcategory ?? post.subCategory ?? null,
        type: post.type || null,
        price: post.price,
        description: post.description || '',
        image: post.image
            ? { url: post.image.url || null, publicId: post.image.publicId || null }
            : null,
        location: post.location || '',
        in_stock: post.in_stock !== false,
        status: post.status,
        featured: Boolean(post.featured),
        sale: Boolean(post.sale),
        discount: post.discount || 0,
        brand: post.brand || null,
        model: post.model || null,
        condition: post.condition || null,
        seller,
        createdAt: post.createdAt,
        updatedAt: post.updatedAt,
    };
};

module.exports = {
    normalizeText,
    tokenize,
    keywordMatches,
    escapeRegex,
    round2,
    CITY_COORDINATES,
    findCity,
    haversineKm,
    percentile,
    priceStats,
    responseStats,
    computeTrust,
    sanitizePost,
};
