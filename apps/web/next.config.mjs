import { securityHeaders } from '../security-headers.mjs';

/** @type {import('next').NextConfig} */
export default {
  poweredByHeader: false,
  devIndicators: false,
  // Accounts can manage memberships from a client record when the dedicated workspace is absent.
  rewrites: async () => ({beforeFiles:[],afterFiles:[],fallback:[{source:'/memberships',destination:'/clients?workspace=memberships'}]}),
  headers: async () => securityHeaders(),
};
