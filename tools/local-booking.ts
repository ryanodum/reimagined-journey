// Publish sample work through the same domain commands and scoped roles used by the staff API.
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { authenticate, login, revokeSession } from '../packages/domains/src/identity.ts';
import { createClient, createProperty } from '../packages/domains/src/crm.ts';
import { setBookableService } from '../packages/domains/src/booking.ts';
import { publishIntakeForm } from '../packages/domains/src/intake.ts';
import type { Window } from '../packages/domains/src/intake-validation.ts';

export async function publishDemoBooking(tenantId: string, email: string, password: string) {
  const identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  let token: string | undefined;
  try {
    const session = await login(identity, { tenantId, email, password, deviceRef: 'disposable-seed' });
    token = session.accessToken;
    const actor = await authenticate(identity, token);
    const db = await app.connect();
    try {
      await db.query('BEGIN');
      await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenantId]);
      for (const [displayName, kind, lifecycle] of [
        ['Juniper House', 'company', 'client'],
        ['Elliot Bennett', 'person', 'lead']
      ] as const)
        await createClient(db, actor, { requestId: randomUUID(), displayName, kind, lifecycle });
      const avery = await createClient(db, actor, {
        requestId: randomUUID(),
        displayName: 'Avery Morgan',
        kind: 'person',
        lifecycle: 'client',
        contact: {
          displayName: 'Avery Morgan',
          hubAccess: true,
          emailAllowed: true,
          methods: [{ kind: 'email', primary: true, value: 'avery@example.test' }]
        }
      });
      await createProperty(db, actor, {
        requestId: randomUUID(),
        clientId: avery.id,
        label: 'Home',
        addressLine: '1 Main Street',
        city: 'Burlington',
        region: 'VT',
        postalCode: '05401',
        countryCode: 'US',
        latitude: 44.47553,
        longitude: -73.21963
      });
      const lawn = await setBookableService(db, tenantId, {
        commandId: randomUUID(),
        name: 'Lawn care',
        description: 'Mowing, edging, and general lawn care.',
        durationMinutes: 60,
        unitPriceMinor: '9000',
        published: true,
        quantityAllowed: false
      });
      const garden = await setBookableService(db, tenantId, {
        commandId: randomUUID(),
        name: 'Garden maintenance',
        description: 'Weeding, pruning, and seasonal garden care.',
        durationMinutes: 90,
        unitPriceMinor: '14500',
        published: true,
        quantityAllowed: false
      });
      const windows: Window[] = Array.from({ length: 7 }, (_, i) => ({
        memberId: actor.memberId,
        isoWeekday: i + 1,
        localStart: '08:00',
        localEnd: '18:00'
      }));
      const common = {
        timezone: 'America/New_York',
        workWindows: windows,
        leadMinutes: 0,
        slotIntervalMinutes: 30,
        accentColor: '#143e31',
        serviceArea: {
          type: 'Polygon',
          coordinates: [
            [
              [-73.31, 44.39],
              [-73.08, 44.39],
              [-73.08, 44.55],
              [-73.31, 44.55],
              [-73.31, 44.39]
            ]
          ]
        }
      };
      const service = await publishIntakeForm(db, actor, {
        ...common,
        commandId: randomUUID(),
        name: 'Book a service',
        slug: 'book-a-service',
        bookingType: 'service',
        isDefault: true,
        visibleInHub: true,
        serviceIds: [lawn.id, garden.id],
        pages: [{ heading: 'Service details', questions: [] }]
      });
      const assessment = await publishIntakeForm(db, actor, {
        ...common,
        commandId: randomUUID(),
        name: 'Request an assessment',
        slug: 'request-an-assessment',
        bookingType: 'assessment',
        approvalRequired: true,
        pages: [
          {
            heading: 'Site details',
            questions: [
              { id: randomUUID(), label: 'Photos of the property', kind: 'images', required: false }
            ]
          }
        ]
      });
      await db.query('COMMIT');
      return { serviceToken: service.token, assessmentToken: assessment.token };
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  } finally {
    try {
      if (token) await revokeSession(identity, token);
    } finally {
      await Promise.all([identity.end(), app.end()]);
    }
  }
}
