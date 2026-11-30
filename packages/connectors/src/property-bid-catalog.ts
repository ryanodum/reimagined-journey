export const measurementPartners = {
  eagleview: {
    name: 'EagleView roof measurements',
    feature: 'AP-119',
    scopes: ['roof:order', 'roof:read'],
    countries: ['US', 'CA'],
    connect: true,
  },
  responsibid: {
    name: 'ResponsiBid and CrewCal',
    feature: 'AP-124',
    scopes: ['bid:import', 'contact:sync', 'crew:schedule'],
    countries: ['US', 'CA', 'GB', 'AU'],
    connect: true,
  },
} as const;
