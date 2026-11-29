/** @type {import('next').NextConfig} */

// Baseline security headers on every route. CSP is enforcing (was Report-Only
// through PR 543) with the allowlist that matched live traffic (Google,
// Supabase, Stripe, Razorpay, Vercel scripts).
const CSP = [
  "default-src 'self'",
  // cdn.jsdelivr.net: the on-device voice (lib/naturalVoice.ts) and model (lib/localModel.ts) are
  // imported from it at run time; without it both were blocked and fell back silently.
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://js.stripe.com https://checkout.razorpay.com https://*.vercel-scripts.com https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https:",
  // 127.0.0.1:47321: the computer listener's status (public/wake), so a tab doesn't log the day twice.
  "connect-src 'self' https: wss: http://127.0.0.1:47321",
  "media-src 'self' blob: data: https:",
  "worker-src 'self' blob:",
  "frame-src 'self' https://js.stripe.com https://checkout.stripe.com https://api.razorpay.com https://checkout.razorpay.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self' https://accounts.google.com",
  "object-src 'none'",
].join("; ");

const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
  { key: "X-DNS-Prefetch-Control", value: "on" },
  { key: "Permissions-Policy", value: "camera=(self), microphone=(self), geolocation=(self), payment=(self), display-capture=(self), clipboard-read=(self), clipboard-write=(self), accelerometer=(self), gyroscope=(self), magnetometer=(self), screen-wake-lock=(self)" },
  { key: "Content-Security-Policy", value: CSP },
];

const nextConfig = {
  // standalone only for Docker; Vercel manages its own output
  ...(process.env.VERCEL ? {} : { output: "standalone" }),
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "lh3.googleusercontent.com" },
      { protocol: "https", hostname: "avatars.githubusercontent.com" },
    ],
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

module.exports = nextConfig;
