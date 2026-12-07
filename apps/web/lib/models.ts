import type { ClientAddress } from '../components/BillingAddress';
export interface ClientRow {
  billingAddress?: ClientAddress | null;
  id: string;
  displayName: string;
  kind: 'person' | 'company';
  lifecycle: 'lead' | 'client';
  archived: boolean;
  revision: number;
  leadSourceId: string | null;
}
export interface Method {
  id: string;
  kind: string;
  value: string;
  label: string | null;
  primary: boolean;
}
export interface Contact {
  id: string;
  revision: number;
  displayName: string;
  roleLabel: string | null;
  billingContact: boolean;
  hubAccess: boolean;
  emailAllowed: boolean;
  smsAllowed: boolean;
  methods: Method[];
}
export interface Property {
  archivedAt?: string | null;
  id: string;
  revision: number;
  label: string | null;
  addressLine: string;
  city: string;
  region: string | null;
  postalCode: string | null;
  countryCode: string;
  latitude: number | null;
  longitude: number | null;
  contactIds: string[];
}
export interface Client extends ClientRow {
  contacts: Contact[];
  properties: Property[];
  tags: string[];
  attributions: {
    source: string | null;
    medium: string | null;
    campaign: string | null;
    term: string | null;
    content: string | null;
  }[];
}
export interface RequestRow {
  id: string;
  summary: string;
  status: string;
  clientId: string;
  propertyId: string | null;
  createdAt: string;
  duplicateCandidateCount: number;
}
export const clientFields = 'id displayName kind lifecycle archived revision leadSourceId';
export const contactFields =
  'id revision displayName roleLabel billingContact hubAccess emailAllowed smsAllowed methods { id kind value label primary }';
export const propertyFields =
  'id revision archivedAt label addressLine city region postalCode countryCode latitude longitude contactIds';
export const detailFields =
  clientFields +
  ' billingAddress { addressLine line2 city region postalCode countryCode } contacts { ' +
  contactFields +
  ' } properties { ' +
  propertyFields +
  ' } tags attributions { source medium campaign term content }';

export const requestFields = 'id summary status clientId propertyId createdAt duplicateCandidateCount';
