export function readServiceAddress(form: FormData) {
  const field = (name: string) => String(form.get('service-' + name) ?? '').trim();
  return {
    addressLine: field('addressLine'),
    city: field('city'),
    region: field('region') || null,
    postalCode: field('postalCode') || null,
    countryCode: field('countryCode').toUpperCase(),
  };
}
