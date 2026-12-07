import { securityHeaders } from '../security-headers.mjs';

/** @type {import('next').NextConfig} */
export default {
  poweredByHeader: false,
  devIndicators: false,
  headers: async () => securityHeaders({ embeddedBooking: true }),
};
