import test from 'node:test';
import assert from 'node:assert/strict';
import { EagleViewLive } from '../../packages/connectors/src/roof-orders.ts';
import { BidContactLive, readBid } from '../../packages/connectors/src/responsibid.ts';
const cred = {
  access: 'contract-fixture',
  expiresAt: 0,
  account: 'test',
  base: 'https://apicenter.eagleview.com',
};
test('EagleView HTTP transport prices selected products, charges a single reference and parses measured report totals', async () => {
  const calls: { url: string; body: Record<string, unknown> | null }[] = [];
  const send: typeof fetch = async (dest, init) => {
    const url = String(dest),
      headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), 'Bearer contract-fixture');
    assert.equal(init?.redirect, 'error');
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url.endsWith('/v2/Product/GetAvailableProducts'))
      return Response.json([
        {
          productID: 11,
          name: 'Roof',
          IsRoofProduct: true,
          deliveryProducts: [{ productID: 4, name: 'Normal' }],
        },
      ]);
    if (url.endsWith('/v2/Order/PriceOrder')) return Response.json({ MinPrice: 58, MaxPrice: 85.1 });
    if (url.endsWith('/v2/Order/PlaceOrder')) return Response.json({ OrderId: 80, ReportIds: [9001] });
    assert(url.endsWith('/v2/Report/GetReport?reportId=9001'));
    return Response.json({
      ReportId: 9001,
      ReferenceId: 'bound-order',
      DateCompleted: '2026-10-29T10:00:00Z',
      Status: 'Completed',
      Area: '2,140.5',
      Pitch: '6/12',
      LengthRidge: '45.5',
      TotalRoofFacets: '9',
    });
  };
  const port = new EagleViewLive(cred, send),
    order = {
      reference: 'bound-order',
      product: 11,
      delivery: 4,
      address: {
        street: '631 Timber Lane',
        city: 'Boston',
        region: 'MA',
        country: 'US',
        postal: '02115',
        latitude: null,
        longitude: null,
      },
    };
  assert.equal((await port.products())[0].deliveries[0].id, 4);
  assert.deepEqual(await port.price(order), { minimum: '5800', maximum: '8510' });
  assert.equal(await port.order(order), '9001');
  const report = await port.read('9001');
  assert.deepEqual(report.measurements, [
    { key: 'roof_area', quantity: '2140.5', unit: 'sq_ft' },
    { key: 'ridge_length', quantity: '45.5', unit: 'ft' },
  ]);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[1].body, calls[2].body);
  assert.deepEqual(calls[2].body?.OrderReports, [
    {
      ReportAddresses: [
        {
          Address: '631 Timber Lane',
          City: 'Boston',
          State: 'MA',
          Zip: '02115',
          Country: 'US',
          AddressType: 1,
        },
      ],
      PrimaryProductId: 11,
      DeliveryProductId: 4,
      MeasurementInstructionType: 2,
      AddOnProductIds: [],
      ReferenceId: 'bound-order',
    },
  ]);
});
test('ResponsiBid refuses unpriced or unreconciled selected lines and restricts the deployment-supplied update contract to the official vendor host', async () => {
  const prior = process.env.FSM_RESPONSIBID_CONTACT_UPDATE;
  try {
    assert.throws(() => readBid({ CompanyBid: { status: 'Scheduled' }, SelectedServices: 'Unpriced job' }));
    const person = { first: 'Jamie', last: 'Avery', email: 'jamie@example.test', phone: '+16175550101' };
    const transport: typeof fetch = async (url, opts) => {
      assert.equal(String(url), 'https://api-connect.bids.responsibid.com/api/v1/contact-fixture/317');
      assert.equal(opts?.method, 'PATCH');
      assert.equal(new Headers(opts.headers).get('Authorization'), 'Bearer contract-fixture');
      assert.deepEqual(JSON.parse(String(opts.body)), {
        First: 'Jamie',
        Last: 'Avery',
        Address: 'jamie@example.test',
        Tel: '+16175550101',
      });
      return new Response(null, { status: 204 });
    };
    const port = new BidContactLive(cred, transport),
      template = {
        method: 'PATCH',
        path: '/api/v1/contact-fixture/{id}',
        fields: { first: 'First', last: 'Last', email: 'Address', phone: 'Tel' },
      };
    delete process.env.FSM_RESPONSIBID_CONTACT_UPDATE;
    await assert.rejects(port.update('317', person, 'receipt'), /approved/);
    process.env.FSM_RESPONSIBID_CONTACT_UPDATE = JSON.stringify({
      ...template,
      path: 'https://untrusted.test/{id}',
    });
    await assert.rejects(port.update('317', person, 'receipt'), /schema/);
    process.env.FSM_RESPONSIBID_CONTACT_UPDATE = JSON.stringify(template);
    await port.update('317', person, 'receipt');
  } finally {
    if (prior === undefined) delete process.env.FSM_RESPONSIBID_CONTACT_UPDATE;
    else process.env.FSM_RESPONSIBID_CONTACT_UPDATE = prior;
  }
});
