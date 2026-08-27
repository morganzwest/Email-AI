import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // packages/contracts ships TypeScript source and is compiled by Next itself.
  transpilePackages: ['@mailtriage/contracts'],
  webpack(config) {
    // packages/contracts is ESM TypeScript source with explicit .js specifiers,
    // which is what Node needs at runtime. Webpack has to be told that a .js
    // specifier may resolve to the .ts file next to it.
    config.resolve.extensionAlias = {
      ...config.resolve.extensionAlias,
      '.js': ['.ts', '.tsx', '.js'],
    };
    return config;
  },
  experimental: {
    // Server Actions receive form input that is validated with Zod at the
    // boundary; the body limit stops an oversized signature paste from
    // becoming a memory problem.
    serverActions: { bodySizeLimit: '1mb' },
  },
};

export default nextConfig;
