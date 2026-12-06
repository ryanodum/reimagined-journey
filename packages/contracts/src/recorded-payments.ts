export const recordedPaymentMethods = {
  cash: 'Cash',
  check: 'Check',
  bank_transfer: 'Bank transfer',
  external_card: 'External card',
  venmo: 'Venmo',
  zelle: 'Zelle',
  paypal: 'PayPal',
  other: 'Other',
} as const;
export type RecordedPaymentMethod = keyof typeof recordedPaymentMethods;
export function isRecordedPaymentMethod(value: string): value is RecordedPaymentMethod {
  return Object.hasOwn(recordedPaymentMethods, value);
}

/** An external payment already received by the operator; no processor or card credentials. */
export interface ReceivedPaymentInput {
  invoiceId: string;
  method: RecordedPaymentMethod;
  amountMinor: string;
  receivedOn: string;
  reference: string;
}
export interface ReceivedPaymentIntent {
  commandId: string;
  input: ReceivedPaymentInput;
}
