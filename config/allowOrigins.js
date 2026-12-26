const allowedOrigins = [
    // Existing origins
    'https://localhost', // Capacitor Android/iOS WebView origin
    'capacitor://localhost', // iOS Capacitor scheme
    'http://localhost',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://localhost:4173',
    'http://localhost:8201',
    'https://server-32bo.onrender.com',
    'https://client-qqq1.vercel.app',

    // Add React Native Web origins
    'http://localhost:8081', // React Native Web default
    'http://localhost:19006', // Expo Web default
    'http://localhost:19000', // Expo Metro bundler
    'http://localhost:19001', // Expo Metro alternative
    'http://127.0.0.1:8081', // Localhost alternative

    // For physical devices (replace with your actual IP)
    'http://192.168.1.100:8081', // Your computer's IP - UPDATE THIS

    // For Expo Go app (native)
    'exp://localhost:19000',
    'exp://127.0.0.1:19000',
];

// Vercel preview deployments of this project get a unique subdomain
// per deployment (client-qqq1-<hash>-anismhamids-projects.vercel.app);
// allow those exact project previews, not vercel.app in general.
const vercelPreviewPattern =
    /^https:\/\/client-qqq1(-[a-z0-9]+)?(-anismhamids-projects)?\.vercel\.app$/;

const isAllowedOrigin = (origin) =>
    !origin ||
    allowedOrigins.includes(origin) ||
    vercelPreviewPattern.test(origin);

module.exports = { allowedOrigins, isAllowedOrigin };
