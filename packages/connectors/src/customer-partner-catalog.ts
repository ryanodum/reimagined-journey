export const customerPartners = {
  hatch: {
    name: 'Hatch',
    feature: 'AP-128',
    scopes: ['contact:sync', 'history:write'],
    countries: ['US', 'CA'],
    connect: false,
  },
  loyalas: { name: 'LoyalAs', feature: 'AP-129', scopes: ['lead:ingest'], countries: [], connect: false },
  broadly: { name: 'Broadly', feature: 'AP-130', scopes: ['reviews:request'], countries: [], connect: false },
} as const;
export type CustomerPartner = keyof typeof customerPartners;
