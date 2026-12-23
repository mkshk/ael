import path from 'node:path';
import type { NextConfig } from 'next';
import { CALLBACK_HEADERS, securityHeaders } from './security-headers';

const dev = process.env.NODE_ENV === 'development';

const config: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  // The pnpm workspace root, so the site can use the app's design tokens (../app/...).
  turbopack: { root: path.join(import.meta.dirname, '..') },
  images: { unoptimized: true },
  async headers() {
    return [
      { source: '/:path*', headers: securityHeaders(dev) },
      { source: '/auth/callback', headers: CALLBACK_HEADERS },
    ];
  },
};

export default config;
