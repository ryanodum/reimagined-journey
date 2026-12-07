import { securityHeaders } from '../security-headers.mjs';

/** @type {import('next').NextConfig} */
export default {
  // Keep internal rewrites on the listening origin, including deployments bound to 127.0.0.1.
  skipProxyUrlNormalize: true,
  poweredByHeader: false,
  devIndicators: false,
  headers: async () => securityHeaders({ embeddedBooking: true }),
};
