import { createHmac } from 'node:crypto';
import { equal, fail, str, scalar, type LeadPort, type Wire, type PartnerLead } from './partner-rails.ts';
export class AngiLeads implements LeadPort {
  decode(o: Wire): PartnerLead {
    const id = scalar(o.leadOid),
      name = str(o.name) || [str(o.firstName), str(o.lastName)].filter(Boolean).join(' ');
    if (!id || !name || !str(o.taskName)) return fail('Missing Angi lead identity or service request.');
    return {
      id,
      name,
      email: str(o.email) || undefined,
      phone: str(o.primaryPhone) || undefined,
      category: str(o.taskName),
      description: str(o.comments) || str(o.taskName),
      city: str(o.city),
      postalCode: str(o.postalCode),
      addressLine: str(o.address),
      region: str(o.stateProvince),
      attribution: { source: 'Angi', medium: 'partner', campaign: str(o.leadSource) },
    };
  }
}
export class CallRailCalls implements LeadPort {
  verify(key: string, bytes: Buffer, signature: string) {
    return equal(signature, createHmac('sha1', key).update(bytes).digest('base64'));
  }
  decode(o: Wire): PartnerLead | null {
    // This callback URL is registered for Post-Call. Distinct SMS and form payloads never contain this call tuple.
    if (
      !o.tracking_phone_number ||
      !o.start_time ||
      o.duration === undefined ||
      o.form_data ||
      o.message_body
    )
      return null;
    const id = scalar(o.call_id ?? o.id),
      phone = str(o.customer_phone_number);
    if (!id || !phone) return fail('CallRail post-call payload lacks its call identifier or caller.');
    const name = str(o.customer_name) || phone,
      summary = str(o.call_summary ?? o.summary ?? o.transcription).slice(0, 7700);
    let recording: string | undefined;
    const uri = str(o.recording_player ?? o.recording);
    if (uri) {
      try {
        const u = new URL(uri);
        if (u.protocol === 'https:' && u.hostname.endsWith('.callrail.com') && !u.username && !u.password)
          recording = u.href;
      } catch {
        /* The call can still be captured when the recording has expired. */
      }
    }
    return {
      id,
      name,
      phone,
      description: summary || 'Inbound call from ' + name,
      recording,
      category: 'Phone call',
      city: str(o.customer_city),
      region: str(o.customer_state),
      attribution: {
        source: str(o.utm_source ?? o.source_name),
        medium: str(o.utm_medium ?? o.medium),
        campaign: str(o.utm_campaign ?? o.campaign),
        keyword: str(o.utm_term ?? o.keywords),
      },
    };
  }
}
