'use client';
import { useWebLocale } from './WebLocale';
import { BillingAddress, readBillingAddress } from './BillingAddress';
import { useState } from 'react';
import {
  clientFields,
  contactFields,
  propertyFields,
  type ClientRow,
  type Client,
  type Contact,
  type Property,
} from '../lib/models';
import { PropertyAddressFields } from './PropertyAddressFields';
import { RecordForm, value } from './RecordForm';
const check = (d: FormData, k: string) => d.has(k);
type Done<T> = { onSaved: (value: T) => void; onCancel: () => void };
export function ClientEditor({ client, ...done }: Done<ClientRow> & { client: Client }) {
  return (
    <RecordForm
      title="Edit client"
      submitLabel="Save client"
      operation="editClient"
      inputType="EditClientInput"
      fields={'{' + clientFields + ' billingAddress {addressLine line2 city region postalCode countryCode}}'}
      prepare={(d) => ({
        clientId: client.id,
        expectedRevision: client.revision,
        displayName: value(d, 'name'),
        kind: value(d, 'kind'),
        leadSourceId: client.leadSourceId,
        billingAddress: readBillingAddress(d),
      })}
      {...done}
    >
      <label>
        Name
        <input name="name" required defaultValue={client.displayName} />
      </label>
      <label>
        Kind
        <select name="kind" defaultValue={client.kind}>
          <option value="person">Person</option>
          <option value="company">Company</option>
        </select>
      </label>
      <BillingAddress address={client.billingAddress} />
    </RecordForm>
  );
}
export function PropertyEditor({
  client,
  property,
  ...done
}: Done<Property> & { client: Client; property?: Property }) {
  return (
    <RecordForm
      title={property ? 'Edit property' : 'Add property'}
      submitLabel="Save property"
      operation={property ? 'updateProperty' : 'createProperty'}
      inputType={property ? 'UpdatePropertyInput' : 'CreatePropertyInput'}
      fields={'{' + propertyFields + '}'}
      prepare={(d) => {
        const lat = value(d, 'lat'),
          lon = value(d, 'lon');
        if (Boolean(lat) !== Boolean(lon)) throw new Error('Enter both coordinates for a map pin.');
        return {
          clientId: client.id,
          ...(property ? { propertyId: property.id, expectedRevision: property.revision } : {}),
          label: value(d, 'label') || null,
          addressLine: value(d, 'address'),
          city: value(d, 'city'),
          region: value(d, 'region') || null,
          postalCode: value(d, 'postal') || null,
          countryCode: value(d, 'country').toUpperCase(),
          latitude: lat ? Number(lat) : null,
          longitude: lon ? Number(lon) : null,
        };
      }}
      {...done}
    >
      <label>
        Property label
        <input name="label" defaultValue={property?.label || ''} />
      </label>
      <PropertyAddressFields clientId={client.id} property={property} />
    </RecordForm>
  );
}
export function ContactEditor({
  client,
  contact,
  ...done
}: Done<Contact> & { client: Client; contact?: Contact }) {
  const { t } = useWebLocale();
  const [methods, setMethods] = useState(
    () =>
      contact?.methods.map((m) => ({
        key: m.id,
        kind: m.kind,
        value: m.value,
        label: m.label || '',
        primary: m.primary,
      })) ?? []
  );
  return (
    <RecordForm
      title={contact ? 'Edit contact' : 'Add contact'}
      submitLabel="Save contact"
      operation={contact ? 'updateClientContact' : 'createClientContact'}
      inputType={contact ? 'UpdateClientContactInput' : 'CreateClientContactInput'}
      fields={'{' + contactFields + '}'}
      prepare={(d) => ({
        clientId: client.id,
        ...(contact ? { contactId: contact.id, expectedRevision: contact.revision } : {}),
        displayName: value(d, 'name'),
        roleLabel: value(d, 'role') || null,
        billingContact: check(d, 'billing'),
        hubAccess: check(d, 'hub'),
        emailAllowed: check(d, 'allowEmail'),
        smsAllowed: check(d, 'allowSms'),
        methods: methods.map((m) => ({
          kind: value(d, m.key + 'kind'),
          value: value(d, m.key + 'value'),
          label: value(d, m.key + 'label') || null,
          primary: check(d, m.key + 'primary'),
        })),
      })}
      {...done}
    >
      <label>
        Contact name
        <input name="name" required defaultValue={contact?.displayName} />
      </label>
      <label>
        Role or relationship
        <input name="role" defaultValue={contact?.roleLabel || ''} />
      </label>
      <fieldset>
        <legend>Contact methods</legend>
        {methods.map((m) => (
          <div key={m.key} className="method-row">
            <div className="cols">
              <label>
                Method
                <select name={m.key + 'kind'} defaultValue={m.kind}>
                  <option value="email">Email</option>
                  <option value="phone">Phone</option>
                </select>
              </label>
              <label>
                Address or number
                <input name={m.key + 'value'} required defaultValue={m.value} />
              </label>
            </div>
            <label>
              Label
              <input name={m.key + 'label'} defaultValue={m.label} />
            </label>
            <div className="split">
              <label className="check">
                <input type="checkbox" name={m.key + 'primary'} defaultChecked={m.primary} />
                Primary method
              </label>
              <button
                className="text-button"
                type="button"
                onClick={() => setMethods((list) => list.filter((row) => row.key !== m.key))}
              >
                Remove method
              </button>
            </div>
          </div>
        ))}
        <button
          type="button"
          className="secondary"
          onClick={() =>
            setMethods((list) => [
              ...list,
              { key: crypto.randomUUID(), kind: 'email', value: '', label: '', primary: !list.length },
            ])
          }
        >
          Add method
        </button>
      </fieldset>
      <fieldset>
        <legend>Preferences</legend>
        <p>{t('For online invoice payment, designate a billing contact, allow email and enable Client Hub access.')}</p>
        <div className="check-grid">
          {[
            ['billing', 'Billing contact', contact?.billingContact],
            ['hub', 'Client Hub access', contact?.hubAccess],
            ['allowEmail', 'Allow email', contact?.emailAllowed ?? true],
            ['allowSms', 'Allow SMS', contact?.smsAllowed ?? false],
          ].map(([key, label, checked]) => (
            <label key={String(key)} className="check">
              <input type="checkbox" name={String(key)} defaultChecked={Boolean(checked)} />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
    </RecordForm>
  );
}
