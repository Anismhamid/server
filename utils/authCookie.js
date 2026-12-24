const AUTH_COOKIE_NAME = 'safqa_token';

// The client (Vercel) and API (Render) are cross-site in production, so the
// auth cookie must be Secure + SameSite=None or browsers will not store/send
// it. Render sets RENDER=true even when NODE_ENV was not configured, so do not
// rely on NODE_ENV alone.
const isProduction =
    process.env.NODE_ENV === 'production' ||
    process.env.RENDER === 'true' ||
    process.env.COOKIE_SECURE === 'true';

const getCookieOptions = () => ({
    httpOnly: true,
    secure: isProduction,
    sameSite: isProduction ? 'none' : 'lax',
    // CHIPS: allows the cross-site cookie in browsers that block
    // unpartitioned third-party cookies.
    partitioned: isProduction,
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: '/',
});

/**
 * خيارات المسح — يجب أن تتطابق مع خيارات set
 * لكن بدون maxAge (أو مع expires في الماضي).
 */
const getClearCookieOptions = () => {
    const { maxAge, ...options } = getCookieOptions();

    return {
        ...options,
        expires: new Date(0), // ← بديل صريح
    };
};

const setAuthCookie = (res, token) => {
    res.cookie(AUTH_COOKIE_NAME, token, getCookieOptions());
};

const clearAuthCookie = (res) => {
    res.clearCookie(AUTH_COOKIE_NAME, getClearCookieOptions());
};

module.exports = {
    AUTH_COOKIE_NAME,
    setAuthCookie,
    clearAuthCookie,
};
