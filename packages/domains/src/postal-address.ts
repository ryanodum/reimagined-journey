export interface PostalAddress {
  addressLine: string;
  line2?: string | null;
  city: string;
  region?: string | null;
  postalCode?: string | null;
  countryCode: string;
}

/** Legacy imports used the alternate line, province and country spellings. */
export function postalAddress(value: Record<string, string | null> | null) {
  if (!value) return null;
  const addressLine = value.addressLine || value.line1 || value.street1;
  if (!addressLine) return null;
  return {
    addressLine,
    line2: value.line2 || null,
    city: value.city || null,
    region: value.region || value.province || null,
    postalCode: value.postalCode || null,
    countryCode: value.countryCode || value.country || null,
  };
}

export function mailingLines(
  billing: Record<string, string | null> | null,
  property: Record<string, string | null>,
) {
  const address = postalAddress(billing) ?? postalAddress(property);
  if (!address) return [];
  return [
    address.addressLine,
    address.line2,
    [address.city, address.region, address.postalCode].filter(Boolean).join(' '),
    address.countryCode,
  ].filter((v): v is string => !!v);
}
