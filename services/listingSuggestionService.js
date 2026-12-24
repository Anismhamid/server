const { getPriceInsights } = require('./priceInsights');
const { normalizeText } = require('../utils/marketInsights');
const { CATEGORY_ALIASES } = require('../utils/categoryAliases');
const { TYPE_ALIASES } = require('../utils/typeAliases');
const {
    normalizeCategory,
    normalizeType,
    CATEGORY_TYPES,
} = require('../utils/searchNormalizer');

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_PRICE = 10000000;
const ALLOWED_LANGUAGES = ['ar', 'he', 'en'];

class SuggestionError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

const aiUnavailable = () =>
    new SuggestionError(
        503,
        'AI_UNAVAILABLE',
        'AI listing suggestion is unavailable right now. Add a short hint about the item or fill the listing manually.',
    );

// ------------------------------------------------------------------
// Image URL validation (SSRF guard): https only, no credentials,
// standard port, and the host must be Cloudinary (this project's
// image host) or an explicitly configured allowed host.
// ------------------------------------------------------------------
const validateImageUrl = (imageUrl) => {
    let url;
    try {
        url = new URL(imageUrl);
    } catch {
        throw new SuggestionError(
            400,
            'INVALID_IMAGE_URL',
            'imageUrl must be a valid URL',
        );
    }

    if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        (url.port && url.port !== '443')
    ) {
        throw new SuggestionError(
            400,
            'INVALID_IMAGE_URL',
            'imageUrl must be an https URL without credentials',
        );
    }

    const extraHosts = String(process.env.AI_IMAGE_ALLOWED_HOSTS || '')
        .split(',')
        .map((host) => host.trim().toLowerCase())
        .filter(Boolean);

    const isCloudinary = url.hostname === 'res.cloudinary.com';
    if (!isCloudinary && !extraHosts.includes(url.hostname.toLowerCase())) {
        throw new SuggestionError(
            400,
            'INVALID_IMAGE_URL',
            'imageUrl host is not allowed; upload the image to Safqa first',
        );
    }

    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    if (
        isCloudinary &&
        cloudName &&
        !url.pathname.startsWith(`/${cloudName}/`)
    ) {
        throw new SuggestionError(
            400,
            'INVALID_IMAGE_URL',
            'imageUrl does not belong to the Safqa image account',
        );
    }

    return url;
};

const fetchImageBase64 = async (url) => {
    const timeoutMs = Math.min(
        30000,
        Math.max(3000, Number(process.env.AI_IMAGE_FETCH_TIMEOUT_MS) || 10000),
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const response = await fetch(url, {
            method: 'GET',
            redirect: 'error',
            signal: controller.signal,
            headers: { Accept: 'image/jpeg,image/png,image/webp,image/gif' },
        });

        if (!response.ok) {
            throw new Error(`Image fetch failed: ${response.status}`);
        }

        const contentType = String(
            response.headers.get('content-type') || '',
        ).toLowerCase();
        if (!/^image\/(jpeg|png|webp|gif)\b/.test(contentType)) {
            throw new Error(`Unsupported image content type: ${contentType}`);
        }

        const declaredLength = Number(
            response.headers.get('content-length') || 0,
        );
        if (declaredLength > MAX_IMAGE_BYTES) {
            throw new Error('Image is too large');
        }

        if (!response.body || typeof response.body.getReader !== 'function') {
            const buffer = Buffer.from(await response.arrayBuffer());
            if (buffer.length > MAX_IMAGE_BYTES) {
                throw new Error('Image is too large');
            }
            return buffer.toString('base64');
        }

        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.length;
            if (total > MAX_IMAGE_BYTES) {
                await reader.cancel();
                throw new Error('Image is too large');
            }
            chunks.push(Buffer.from(value));
        }

        if (!total) throw new Error('Image is empty');
        return Buffer.concat(chunks).toString('base64');
    } finally {
        clearTimeout(timer);
    }
};

// ------------------------------------------------------------------
// Suggestion sanitization: only known categories/subcategories,
// bounded text and price, confidence within [0, 1].
// ------------------------------------------------------------------
const cleanText = (value, maxLength) =>
    typeof value === 'string'
        ? value.replace(/\s+/g, ' ').trim().slice(0, maxLength)
        : '';

const cleanPrice = (value) => {
    const price = Number(value);
    if (!Number.isFinite(price) || price <= 0 || price > MAX_PRICE) {
        return null;
    }
    return Math.round(price);
};

const sanitizeSuggestion = (raw, source) => {
    const category =
        normalizeCategory(raw?.category) ||
        (CATEGORY_TYPES[raw?.category] ? raw.category : null);
    const subcategory = category
        ? normalizeType(raw?.subcategory, category)
        : null;

    const confidenceValue = Number(raw?.confidence);
    const confidence = Number.isFinite(confidenceValue)
        ? Math.min(1, Math.max(0, confidenceValue))
        : source === 'vision'
          ? 0.6
          : 0.3;

    return {
        title: cleanText(raw?.title, 120),
        category,
        subcategory,
        description: cleanText(raw?.description, 500),
        suggestedPrice: cleanPrice(raw?.suggestedPrice),
        priceRange: null,
        confidence: Math.round(confidence * 100) / 100,
        source,
        needsReview: true,
    };
};

const attachPriceInsights = async (suggestion) => {
    if (!suggestion.category) return suggestion;

    try {
        const insights = await getPriceInsights({
            category: suggestion.category,
            subcategory: suggestion.subcategory || '',
        });
        if (insights.sampleCount >= 3 && insights.median) {
            if (!suggestion.suggestedPrice) {
                suggestion.suggestedPrice = cleanPrice(insights.median);
            }
            if (insights.p25 && insights.p75) {
                suggestion.priceRange = {
                    min: Math.round(insights.p25),
                    max: Math.round(insights.p75),
                };
            }
        }
    } catch (error) {
        console.error('[ai] price insights for suggestion failed:', error.message);
    }
    return suggestion;
};

// ------------------------------------------------------------------
// Ollama vision (only when OLLAMA_VISION_MODEL is configured)
// ------------------------------------------------------------------
const visionSuggestion = async ({ imageUrl, hint, language }) => {
    const model = String(process.env.OLLAMA_VISION_MODEL || '').trim();
    if (!model) return null;

    const url = validateImageUrl(imageUrl);
    const imageBase64 = await fetchImageBase64(url);

    const ollamaUrl = String(
        process.env.OLLAMA_URL || 'http://127.0.0.1:11434',
    ).replace(/\/+$/, '');
    const timeoutMs = Math.min(
        120000,
        Math.max(5000, Number(process.env.OLLAMA_VISION_TIMEOUT_MS) || 45000),
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const languageName = { ar: 'Arabic', he: 'Hebrew', en: 'English' }[language];
    const prompt = [
        'You help create a marketplace listing on Safqa from one product photo.',
        `Write title and description in ${languageName}.`,
        'Return ONLY valid JSON with exactly these fields:',
        '{"title": string, "category": string, "subcategory": string or null, "description": string, "suggestedPrice": number or null, "confidence": number between 0 and 1}',
        `category must be one of: ${Object.keys(CATEGORY_TYPES).join(', ')}`,
        `subcategory must be a valid type for the category from: ${JSON.stringify(CATEGORY_TYPES)}`,
        'suggestedPrice is in ILS for a used item in the Umm al-Fahm / Wadi Ara area; use null if unsure.',
        'Describe only what is visible in the photo. Do not invent brand, model, condition or accessories you cannot see.',
        hint ? `Seller hint (may help, verify against the photo): ${hint}` : '',
    ]
        .filter(Boolean)
        .join('\n');

    try {
        const response = await fetch(`${ollamaUrl}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
                model,
                stream: false,
                format: 'json',
                messages: [
                    {
                        role: 'user',
                        content: prompt,
                        images: [imageBase64],
                    },
                ],
                options: { temperature: 0 },
            }),
        });

        if (!response.ok) {
            throw new Error(`Ollama vision failed: ${response.status}`);
        }

        const data = await response.json();
        const content = data?.message?.content;
        if (!content) throw new Error('Ollama vision returned empty content');

        const parsed = JSON.parse(content);
        const suggestion = sanitizeSuggestion(parsed, 'vision');
        if (!suggestion.title) {
            throw new Error('Ollama vision returned no title');
        }
        return suggestion;
    } finally {
        clearTimeout(timer);
    }
};

// ------------------------------------------------------------------
// Heuristic fallback: built ONLY from the seller's hint / file name.
// It never claims to have seen the image.
// ------------------------------------------------------------------
const meaningfulFileName = (imageName) => {
    const base = cleanText(imageName, 200)
        .replace(/\.[a-z0-9]{2,5}$/i, '')
        .replace(/[-_]+/g, ' ')
        .trim();
    if (!base) return '';

    const tokens = base
        .split(/\s+/)
        .filter(
            (token) =>
                token.length >= 3 &&
                !/^\d+$/.test(token) &&
                !/^[0-9a-f]{8,}$/i.test(token) &&
                !/^(img|image|photo|pic|dsc|pxl|screenshot|whatsapp)$/i.test(
                    token,
                ),
        );
    return tokens.join(' ').trim();
};

const findAliasInText = (normalizedText, aliasesByCanonical, allowed) => {
    let best = null;
    for (const [canonical, aliases] of Object.entries(aliasesByCanonical)) {
        if (allowed && !allowed.includes(canonical)) continue;
        for (const alias of [canonical, ...(aliases || [])]) {
            const normalizedAlias = normalizeText(alias);
            if (
                normalizedAlias.length >= 3 &&
                normalizedText.includes(normalizedAlias) &&
                (!best || normalizedAlias.length > best.length)
            ) {
                best = { canonical, length: normalizedAlias.length };
            }
        }
    }
    return best ? best.canonical : null;
};

const heuristicSuggestion = ({ hint, imageName, language }) => {
    const hintText = cleanText(hint, 300);
    const fileText = meaningfulFileName(imageName);
    const basis = hintText || fileText;
    if (!basis) return null;

    const normalized = normalizeText(`${hintText} ${fileText}`);
    // Common product words (Arabic/Hebrew/English) that category aliases miss.
    const PRODUCT_HINTS = [
        { words: ['ايفون', 'iphone', 'هاتف', 'جوال', 'סמארטפון', 'טלפון'], category: 'Electronics', subcategory: 'smartphones' },
        { words: ['لابتوب', 'laptop', 'מחשב נייד'], category: 'Electronics', subcategory: 'laptops' },
        { words: ['سياره', 'سيارة', 'car', 'רכב', 'מכונית'], category: 'Cars', subcategory: 'private' },
        { words: ['كنب', 'كنبه', 'sofa', 'ספה'], category: 'Furniture', subcategory: 'living_room' },
        { words: ['شقه', 'شقة', 'apartment', 'דירה'], category: 'RealEstate', subcategory: 'apartment' },
        { words: ['ثلاجه', 'ثلاجة', 'غساله', 'غسالة', 'fridge', 'מקרר'], category: 'House', subcategory: null },
    ];
    const productHint = PRODUCT_HINTS.find((entry) =>
        entry.words.some((word) => normalized.includes(normalizeText(word))),
    );
    const category =
        productHint?.category ||
        findAliasInText(normalized, CATEGORY_ALIASES, null) ||
        Object.keys(CATEGORY_TYPES).find((key) =>
            normalized.includes(normalizeText(key)),
        ) ||
        null;
    const subcategory = category
        ? productHint?.category === category && productHint.subcategory
            ? productHint.subcategory
            : findAliasInText(normalized, TYPE_ALIASES, CATEGORY_TYPES[category])
        : null;

    const title = cleanText(basis, 120);
    const descriptionTemplates = {
        ar: `إعلان عن ${title}. راجع الوصف وأضف الحالة والتفاصيل قبل النشر.`,
        he: `מודעה על ${title}. בדקו את התיאור והוסיפו מצב ופרטים לפני הפרסום.`,
        en: `Listing for ${title}. Review the description and add condition and details before publishing.`,
    };

    return sanitizeSuggestion(
        {
            title,
            category,
            subcategory,
            description: descriptionTemplates[language],
            suggestedPrice: null,
            confidence: category ? 0.35 : 0.2,
        },
        'heuristic',
    );
};

// ------------------------------------------------------------------
// Entry point
// ------------------------------------------------------------------
const suggestListing = async ({ imageUrl, imageName, hint, language }) => {
    if (typeof imageUrl !== 'string' || !imageUrl.trim()) {
        throw new SuggestionError(
            400,
            'INVALID_IMAGE_URL',
            'imageUrl is required',
        );
    }
    if (imageUrl.length > 2048) {
        throw new SuggestionError(
            400,
            'INVALID_IMAGE_URL',
            'imageUrl is too long',
        );
    }
    if (hint !== undefined && typeof hint !== 'string') {
        throw new SuggestionError(400, 'VALIDATION_ERROR', 'hint must be a string');
    }
    if (imageName !== undefined && typeof imageName !== 'string') {
        throw new SuggestionError(
            400,
            'VALIDATION_ERROR',
            'imageName must be a string',
        );
    }

    const cleanLanguage = ALLOWED_LANGUAGES.includes(language)
        ? language
        : 'ar';
    const cleanHint = cleanText(hint, 300);
    const cleanImageName = cleanText(imageName, 200);

    // Validate the URL up front even on the heuristic path so a bad /
    // SSRF-shaped URL is rejected consistently.
    validateImageUrl(imageUrl.trim());

    let suggestion = null;

    if (String(process.env.OLLAMA_VISION_MODEL || '').trim()) {
        try {
            suggestion = await visionSuggestion({
                imageUrl: imageUrl.trim(),
                hint: cleanHint,
                language: cleanLanguage,
            });
        } catch (error) {
            if (error instanceof SuggestionError) throw error;
            console.error('[ai] vision suggestion failed:', error.message);
            suggestion = null;
        }
    }

    if (!suggestion) {
        suggestion = heuristicSuggestion({
            hint: cleanHint,
            imageName: cleanImageName,
            language: cleanLanguage,
        });
    }

    if (!suggestion || !suggestion.title) {
        throw aiUnavailable();
    }

    return attachPriceInsights(suggestion);
};

module.exports = {
    suggestListing,
    SuggestionError,
    // Exported for smoke tests of the pure parts.
    validateImageUrl,
    sanitizeSuggestion,
    heuristicSuggestion,
    meaningfulFileName,
};
