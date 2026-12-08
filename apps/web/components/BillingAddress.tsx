'use client';
import { useState } from 'react';
export type ClientAddress = {
  addressLine: string | null;
  line2: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
  countryCode: string | null;
};
const fields = [
  ['addressLine', 'Street address', 'address-line1'],
  ['line2', 'Apartment, suite, or PO box', 'address-line2'],
  ['city', 'City', 'address-level2'],
  ['region', 'State or province', 'address-level1'],
  ['postalCode', 'Postal code', 'postal-code'],
  ['countryCode', 'Country code', 'country'],
] as const;
export function readBillingAddress(data: FormData) {
  if (!data.has('separateBillingAddress')) return null;
  return Object.fromEntries(
    fields.map(([key]) => [key, String(data.get('billing-' + key) ?? '').trim() || null]),
  );
}
export function BillingAddress({ address, sameAsService=false }: { address?: ClientAddress | null; sameAsService?:boolean }) {
  const [enabled, setEnabled] = useState(!!address);
  return (
    <fieldset>
      <legend>Billing address</legend>
      <label>
        <input
          name={sameAsService ? 'billingSameAsService' : 'separateBillingAddress'}
          type="checkbox"
          checked={sameAsService ? !enabled : enabled}
          onChange={(e) => setEnabled(sameAsService ? !e.target.checked : e.target.checked)}
        />{' '}
        {sameAsService ? 'Billing same as service' : 'Use a separate mailing address'}
      </label>
      {sameAsService && enabled && <input type="hidden" name="separateBillingAddress" value="1"/>}
      {enabled &&
        fields.map(([key, label, autocomplete]) => (
          <label key={key}>
            {label}
            <input
              name={'billing-' + key}
              autoComplete={'section-billing billing ' + autocomplete}
              defaultValue={address?.[key] ?? ''}
              required={['addressLine', 'city', 'countryCode'].includes(key)}
              maxLength={key === 'countryCode' ? 2 : undefined}
              pattern={key === 'countryCode' ? '[A-Za-z]{2}' : undefined}
            />
          </label>
        ))}
    </fieldset>
  );
}
