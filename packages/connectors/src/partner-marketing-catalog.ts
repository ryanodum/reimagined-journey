export const marketingPartners = {
  sendjim: {
    name: 'SendJim',
    feature: 'AP-131',
    scopes: ['contact:sync', 'mail:send'],
    countries: ['US'],
    connect: false,
  },
  nicejob: {
    name: 'NiceJob Reviews and Referrals',
    feature: 'AP-132',
    scopes: ['reviews:enroll'],
    countries: [],
    connect: false,
  },
  nicejob_sites: {
    name: 'NiceJob Sites',
    feature: 'AP-133',
    scopes: ['lead:ingest'],
    countries: [],
    connect: false,
  },
} as const;
export type MarketingPartner = keyof typeof marketingPartners;
