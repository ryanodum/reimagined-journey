import type { PoolClient } from 'pg';
import type { AddressPort } from '../../connectors/src/places.ts';
import { agentTool, loadAgentForm, type IntakeArgs } from './receptionist-tools.ts';
import { reveal, seal, VoiceError, type Binding } from './receptionist-core.ts';
import { BookingError, bookingAreaEligibility, listBookableServices } from './booking.ts';
import { IntakeError, type IntakeQuestion } from './intake-validation.ts';

type Intent = 'book' | 'request' | 'reschedule' | 'cancel';
type Visit = { visitId: string; revision: number; startsAt: string; timezone: string };
type Dialogue = {
  intent: Intent;
  phase: 'intake' | 'book' | 'verify' | 'visits' | 'times' | 'confirm';
  data: Partial<IntakeArgs>;
  version?: number;
  field?: string;
  visits?: Visit[];
  visit?: Visit;
  times?: string[];
  choice?: string;
  places?: { placeId: string; label: string }[];
};
const confirmation =
  /^(yes[,!\. ]*|confirm|book it|confirm booking|confirm cancellation|confirm reschedule)$/i;
function intentOf(body: string): Intent | undefined {
  if (/\b(reschedul\w*|move|change)\b.*\b(visit|appointment|booking|time)\b|\breschedule\b/i.test(body))
    return 'reschedule';
  if (/\bcancel\b(?:.*\b(visit|appointment|booking)\b|\s*$)/i.test(body)) return 'cancel';
  if (/\b(book|schedule|reserve)\b/i.test(body)) return 'book';
  if (/\b(request|need|arrange)\b.*\b(service|work|repair|quote|estimate|help)\b|^request$/i.test(body))
    return 'request';
}
function time(iso: string, zone: string) {
  return (
    new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: zone }).format(
      new Date(iso)
    ) +
    ' (' +
    zone +
    ')'
  );
}
function numberChoice(word: string, length: number) {
  return /^[1-9]\d*$/.test(word) && Number(word) <= length ? Number(word) - 1 : -1;
}
function answer(q: IntakeQuestion, s: string): unknown {
  switch (q.kind) {
    case 'number':
      return Number.isFinite(Number(s)) ? Number(s) : undefined;
    case 'boolean':
      return /^(yes|true)$/i.test(s) ? true : /^(no|false)$/i.test(s) ? false : undefined;
    case 'date':
      return /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)) ? s : undefined;
    case 'single':
      return q.choices?.find((c) => c.toLowerCase() === s.toLowerCase());
    case 'multiple': {
      const matched = s
        .split(',')
        .map((v) => q.choices?.find((c) => c.toLowerCase() === v.trim().toLowerCase()));
      return matched.length && matched.every(Boolean) ? [...new Set(matched)] : undefined;
    }
    case 'area': {
      const m = s.match(/^(\d+(?:\.\d+)?)\s*(sqft|sqm|acre|hectare)$/i);
      return m ? { value: Number(m[1]), unit: m[2].toLowerCase() } : undefined;
    }
    case 'text':
      return s;
    default:
      return undefined;
  }
}
export async function receptionistSmsAction(
  db: PoolClient,
  t: string,
  c: Binding,
  key: string,
  body: string,
  images: string[],
  places: AddressPort,
  matchedEscalationRule = false
): Promise<string | null> {
  const row = (
    await db.query(
      'SELECT sms_dialogue FROM receptionist_conversations WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
      [t, c.id]
    )
  ).rows[0];
  const word = body.trim();
  let d: Dialogue | null = row.sms_dialogue ? JSON.parse(await reveal(db, t, c.id, row.sms_dialogue)) : null;
  const save = async (state: Dialogue | null, reply: string) => {
    await db.query('UPDATE receptionist_conversations SET sms_dialogue=$3 WHERE tenant_id=$1 AND id=$2', [
      t,
      c.id,
      state ? await seal(db, t, c.id, JSON.stringify(state)) : null
    ]);
    return reply;
  };
  const tool = (kind: Parameters<typeof agentTool>[4], input: Record<string, unknown> = {}) =>
    agentTool(db, t, c.id, key + ':' + kind, kind, input);
  const done = async (reply: string) => {
    await db.query(
      "UPDATE receptionist_conversations SET state='completed',ended_at=now() WHERE tenant_id=$1 AND id=$2",
      [t, c.id]
    );
    return await save(null, reply);
  };
  const wantsCallback = /^(human|callback|call me|talk to (a )?(person|human))$/i.test(word);
  if (wantsCallback || matchedEscalationRule) {
    const address = [d?.data.addressLine, d?.data.city, d?.data.postalCode, d?.data.country]
      .filter(Boolean)
      .join(', ');
    const reason = [
      wantsCallback ? 'Customer requested a callback by text.' : word.slice(0, 120),
      address,
      d?.data.summary
    ]
      .filter(Boolean)
      .join(' ')
      .slice(0, 400);
    if (matchedEscalationRule) await tool('escalate', { reason: word, callbackContext: reason });
    else await tool('callback', { reason });
    return wantsCallback
      ? await done('A team member has been assigned to call you back.')
      : 'A team member will follow up with you.';
  }
  if (d && /^(never mind|nevermind|abort|start over|no thanks)$/i.test(word))
    return await done('The pending action was cancelled. Text us again to start a new request.');
  if (!d) {
    const intent = intentOf(word);
    if (!intent) return null;
    d = {
      intent,
      phase: intent === 'cancel' || intent === 'reschedule' ? 'verify' : 'intake',
      data: { answers: {} }
    };
  }
  await db.query('SAVEPOINT sms_command');
  try {
    if (d.phase === 'verify') {
      const proof = (
        await db.query(
          "SELECT possession_verified_at>now()-interval '15 minutes' ok,challenge_expires>now() AND challenge_hash IS NOT NULL pending FROM receptionist_conversations WHERE tenant_id=$1 AND id=$2",
          [t, c.id]
        )
      ).rows[0];
      if (!proof.ok) {
        if (d.field === 'challenge' && proof.pending)
          return await save(d, 'Reply with the verification code we sent, or text HUMAN for a callback.');
        const challenged = await tool('verify_caller');
        const code = String(challenged.instructions).match(/CALL [0-9A-F]{10}/)?.[0];
        if (!code) return await done('Please request a callback to verify your appointment.');
        d.field = 'challenge';
        return await save(d, 'To verify this phone, reply ' + code + '.');
      }
      const { appointments } = await tool('list_appointments');
      d.visits = appointments as Visit[];
      if (!d.visits.length)
        return await done('There are no eligible upcoming appointments for this verified contact.');
      d.phase = 'visits';
      return await save(
        d,
        'Which appointment would you like to ' +
          d.intent +
          '? Reply with its number.\n' +
          d.visits.map((v, i) => i + 1 + '. ' + time(v.startsAt, v.timezone)).join('\n')
      );
    }
    if (d.phase === 'visits') {
      const n = numberChoice(word, d.visits!.length);
      if (n < 0) return await save(d, 'Reply with one of the listed appointment numbers.');
      d.visit = d.visits![n];
      delete d.visits;
      if (d.intent === 'cancel') {
        d.phase = 'confirm';
        return await save(
          d,
          'Cancel the visit on ' + time(d.visit.startsAt, d.visit.timezone) + '? Reply CONFIRM or NEVER MIND.'
        );
      }
      const offered = await tool('replacement_options', { visitId: d.visit.visitId });
      d.times = offered.startsAt as string[];
      if (!d.times.length)
        return await done('The team has no eligible replacement times. Text HUMAN for a callback.');
      d.phase = 'times';
      return await save(
        d,
        'Choose a new time by number.\n' +
          d.times.map((v, i) => i + 1 + '. ' + time(v, d!.visit!.timezone)).join('\n')
      );
    }
    if (d.phase === 'times') {
      const n = numberChoice(word, d.times!.length);
      if (n < 0) return await save(d, 'Reply with one of the listed time numbers.');
      d.choice = d.times![n];
      d.phase = 'confirm';
      return await save(
        d,
        'Move the visit to ' + time(d.choice, d.visit!.timezone) + '? Reply CONFIRM or NEVER MIND.'
      );
    }
    if (d.phase === 'confirm') {
      if (!confirmation.test(word))
        return await save(d, 'Reply CONFIRM to make this change or NEVER MIND to keep the appointment.');
      await tool('change_appointment', {
        visitId: d.visit!.visitId,
        revision: d.visit!.revision,
        action: d.intent,
        startsAt: d.choice
      });
      return await done(
        d.intent === 'cancel'
          ? 'Your appointment was cancelled.'
          : 'Your appointment was moved to ' + time(d.choice!, d.visit!.timezone) + '.'
      );
    }
    if (d.phase === 'book') {
      if (!confirmation.test(word))
        return await save(
          d,
          'Reply CONFIRM to reserve the offered time or NEVER MIND to keep just the request.'
        );
      const result = await tool('book_appointment');
      return await done(
        result.status === 'pending_assessment'
          ? 'Your appointment request is waiting for approval.'
          : 'Your appointment was booked.'
      );
    }
    const form = await loadAgentForm(db, t, c);
    if (d.version && d.version !== form.version)
      return await done('The service form has changed. Please text BOOK or REQUEST to start again.');
    d.version = form.version;
    const manualLocation =
      'Text ADDRESS to change the street address, send latitude, longitude if you know them, or text HUMAN for a callback.';
    const placesContext = () => ({
      tenantId: t,
      connectionId: 'receptionist-places',
      actorGrantId: c.id,
      idempotencyKey: key,
      correlationId: c.id,
      deadline: new Date(Date.now() + 2500).toISOString()
    });
    const suggestPlaces = async (state: Dialogue) => {
      const { addressLine, city, postalCode, country } = state.data;
      const response = await places.autocomplete(placesContext(), {
        input: [addressLine, city, postalCode].filter(Boolean).join(' ').slice(0, 200),
        countries: country ? [country] : [],
        session: c.id
      });
      state.places = response.ok
        ? response.value.suggestions.filter((match) => match.placeId && match.label).slice(0, 5)
        : [];
      const options = state.places.map(
        (match, i) => `${i + 1}. ${match.label.replace(/\s+/g, ' ').slice(0, 180)}`
      );
      const prompt = options.length
        ? 'Which service address is yours? Reply with its number.\n' + options.join('\n')
        : response.ok
          ? 'No matching street address was found.'
          : 'Address search is temporarily unavailable. Text RETRY to search again.';
      return await save(state, prompt + '\n' + manualLocation);
    };
    const questions = form.pages.flatMap((p) => p.questions).filter((q) => q.required);
    const services = await listBookableServices(db, t, form.id);
    const fields: { key: string; label: string }[] = [
      { key: 'summary', label: 'What work would you like us to do?' },
      ...(!c.recognized_contact
        ? [
            { key: 'name', label: 'What is your full name?' },
            { key: 'email', label: 'What is your email address?' }
          ]
        : []),
      { key: 'addressLine', label: 'What is the service street address?' },
      { key: 'postalCode', label: 'What is the postal code?' },
      ...(!c.recognized_contact
        ? [
            { key: 'city', label: 'What city is the property in?' },
            { key: 'country', label: 'What is the two-letter country code (for example US or CA)?' },
            { key: 'location', label: 'Confirm the location of your service address.' }
          ]
        : []),
      ...(form.kind === 'service' && services.length > 1
        ? [{ key: 'service', label: 'Choose a service: ' + services.map((s) => s.name).join(', ') }]
        : []),
      ...questions.map((q) => ({
        key: q.id,
        label:
          q.label +
          (q.choices?.length ? ' (' + q.choices.join(', ') + ')' : '') +
          (q.kind === 'area'
            ? ' (include sqft, sqm, acre or hectare)'
            : q.kind === 'date'
              ? ' (YYYY-MM-DD)'
              : q.kind === 'images'
                ? ' (attach a JPEG or PNG photo)'
                : '')
      }))
    ];
    if (d.field) {
      const q = questions.find((q) => q.id === d!.field);
      if (q?.kind === 'images') {
        if (!images.length) return await save(d, 'Attach a JPEG or PNG photo for ' + q.label + '.');
        if ((d.data.media?.length ?? 0) + images.length > 10)
          return await save(d, 'This form accepts ten photos in total. Please attach fewer.');
        d.data.media = [...(d.data.media ?? []), ...images.map((assetId) => ({ assetId, questionId: q.id }))];
      } else if (q) {
        const val = answer(q, word);
        if (val === undefined)
          return await save(d, 'Please check your answer. ' + fields.find((f) => f.key === q.id)!.label);
        d.data.answers![q.id] = val;
      } else if (d.field === 'location') {
        if (/^address$/i.test(word)) {
          delete d.places;
          d.field = 'addressLine';
          return await save(d, 'What is the service street address?');
        }
        if (/^retry$/i.test(word)) return await suggestPlaces(d);
        const index = numberChoice(word, d.places?.length ?? 0);
        const coords = word.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
        if (index >= 0) {
          const selected = d.places![index];
          const resolved = await places.place(placesContext(), { placeId: selected.placeId, session: c.id });
          if (
            !resolved.ok ||
            resolved.value.country.toUpperCase() !== d.data.country ||
            !resolved.value.line ||
            !resolved.value.city
          )
            return await save(
              d,
              'That address could not be verified. Text RETRY to search again. ' + manualLocation
            );
          Object.assign(d.data, {
            addressLine: resolved.value.line,
            postalCode: resolved.value.postalCode || d.data.postalCode,
            city: resolved.value.city,
            country: resolved.value.country,
            ...resolved.value.point
          });
        } else if (coords && Math.abs(+coords[1]) <= 90 && Math.abs(+coords[2]) <= 180) {
          d.data.latitude = +coords[1];
          d.data.longitude = +coords[2];
        } else {
          return await save(
            d,
            (d.places?.length ? 'Reply with a listed address number. ' : '') + manualLocation
          );
        }
        if (
          !(await bookingAreaEligibility(db, t, {
            formId: form.id,
            postalCode: d.data.postalCode,
            latitude: d.data.latitude!,
            longitude: d.data.longitude!
          }))
        )
          return await save(d, 'This address is outside the service area. ' + manualLocation);
        delete d.places;
      } else {
        if (d.field === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(word))
          return await save(d, 'Enter a valid email address.');
        if (d.field === 'country' && !/^[a-z]{2}$/i.test(word))
          return await save(d, 'Enter a two-letter country code.');
        if (d.field === 'service' && !services.some((s) => s.name.toLowerCase() === word.toLowerCase()))
          return await save(d, fields.find((x) => x.key === 'service')!.label);
        Object.assign(d.data, { [d.field]: d.field === 'country' ? word.toUpperCase() : word });
      }
    }
    const pos = d.field ? fields.findIndex((f) => f.key === d!.field) + 1 : 0;
    if (pos < fields.length) {
      d.field = fields[pos].key;
      if (d.field === 'location') return await suggestPlaces(d);
      return await save(d, fields[pos].label.slice(0, 1500));
    }
    await tool('create_request', d.data);
    if (d.intent === 'request' || form.kind === 'request')
      return await done('Your service request was submitted to the team.');
    const available = await tool('find_appointment');
    if (!available.available)
      return await done(
        'Your service request was submitted. No appointments are available in the next seven days.'
      );
    d.phase = 'book';
    return await save(
      d,
      'The next available time is ' +
        time(String(available.startsAt), String(available.timezone)) +
        '. Reply CONFIRM to book it or NEVER MIND.'
    );
  } catch (error) {
    if (!(error instanceof VoiceError || error instanceof BookingError || error instanceof IntakeError))
      throw error;
    await db.query('ROLLBACK TO SAVEPOINT sms_command');
    return await done(error.message + ' Text HUMAN for a callback, or start again.');
  } finally {
    await db.query('RELEASE SAVEPOINT sms_command');
  }
}
