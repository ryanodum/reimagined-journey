'use client';
import { useEffect, useState } from 'react';
import { graph, message, titleCase } from '../../lib/staff';
import { mutation } from './ServiceNotices';
type Rule = {
  kind: string;
  slot: number;
  channel: string;
  offsetMinutes: number;
  localTime: string | null;
  enabled: boolean;
};
type Template = { kind: string; channel: string; subject: string | null; body: string };
type Settings = {
  suppress: boolean;
  booking: boolean;
  followup: boolean;
  survey: boolean;
  email: string;
  officePhone: string | null;
};
type Admin = {
  settings: Settings;
  rules: Rule[];
  templates: Template[];
  routing: { workType: string; memberId: string | null; company: boolean }[];
};
const emptyRule = (kind: string, slot: number): Rule => ({
  kind,
  slot,
  channel: 'email',
  offsetMinutes: 1440,
  localTime: null,
  enabled: false,
});
export function NoticeSettings() {
  const [data, load] = useState<Admin>(),
    [kind, setKind] = useState('visit'),
    [templateKind, setTemplateKind] = useState('reminder'),
    [medium, setMedium] = useState('email'),
    [templateBody, setTemplateBody] = useState(''),
    [subject, setSubject] = useState(''),
    [work, setWork] = useState('visit'),
    [recipient, setRecipient] = useState('sender'),
    [team, setTeam] = useState<{ id: string; displayName: string }[]>([]),
    [status, say] = useState(''),
    [busy, lock] = useState(false);
  async function refresh() {
    const a = await graph<{ serviceNoticeSettings: Admin }>('{serviceNoticeSettings}');
    load(a.serviceNoticeSettings);
  }
  useEffect(() => {
    let active = true;
    graph<{ serviceNoticeSettings: Admin }>('{serviceNoticeSettings}')
      .then((r) => {
        if (active) load(r.serviceNoticeSettings);
      })
      .catch((e) => {
        if (active) say(message(e));
      });
    (async () => {
      let after: string | null = null;
      const items: { id: string; displayName: string }[] = [];
      for (;;) {
        const rows: { id: string; displayName: string; state: string }[] = (
          await graph<{ teamMembers: { id: string; displayName: string; state: string }[] }>(
            'query($after:ID){teamMembers(limit:100,afterId:$after){id displayName state}}',
            { after }
          )
        ).teamMembers;
        items.push(...rows.filter((r) => r.state === 'active'));
        if (rows.length < 100) break;
        after = rows[99].id;
      }
      if (active) setTeam(items);
    })().catch((e) => {
      if (active) say(message(e));
    });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    const previous = data?.templates.find((r) => r.kind === templateKind && r.channel === medium);
    setTemplateBody(previous?.body ?? '');
    setSubject(previous?.subject ?? '');
  }, [data?.templates, templateKind, medium]);
  useEffect(() => {
    const previous = data?.routing.find((r) => r.workType === work);
    setRecipient(previous?.company ? 'company' : (previous?.memberId ?? 'sender'));
  }, [data?.routing, work]);
  async function save(work: () => Promise<unknown>) {
    lock(true);
    try {
      await work();
      await refresh();
      say('Settings saved.');
    } catch (e) {
      say(message(e));
    } finally {
      lock(false);
    }
  }
  if (!data)
    return (
      <section>
        <h1>Customer communications</h1>
        <p role="status">{status || 'Loading settings…'}</p>
      </section>
    );
  const s = data.settings,
    patch = (key: keyof Settings, v: string | boolean) =>
      load((current) =>
        current ? { ...current, settings: { ...current.settings, [key]: v } } : current
      ),
    rules = [1, 2].map(
      (n) => data.rules.find((r) => r.kind === kind && r.slot === n) ?? emptyRule(kind, n)
    );
  function change(rule: Rule, prop: keyof Rule, value: unknown) {
    load({
      ...data!,
      rules: [
        ...data!.rules.filter((r) => r.kind !== kind || r.slot !== rule.slot),
        { ...rule, [prop]: value },
      ],
    });
  }
  return (
    <section className="card">
      <h1>Customer communications</h1>
      <fieldset disabled={busy}>
        <legend>Appointments and follow-ups</legend>
        {(
          [
            ['suppress', 'Hide Client Hub links in appointment messages'],
            ['booking', 'Email clients when an assessment is approved'],
            ['followup', 'Email a follow-up when a job closes'],
            ['survey', 'Include satisfaction survey'],
          ] as const
        ).map(([k, label]) => (
          <label key={k}>
            <input type="checkbox" checked={s[k]} onChange={(e) => patch(k, e.target.checked)} />
            {label}
          </label>
        ))}
        <label>
          Company reply email
          <input
            required
            type="email"
            value={s.email}
            onChange={(e) => patch('email', e.target.value)}
          />
        </label>
        <label>
          Office callback number
          <input value={s.officePhone ?? ''} onChange={(e) => patch('officePhone', e.target.value)} />
        </label>
        <button
          disabled={!s.email.trim()}
          onClick={() =>
            save(() =>
              mutation('setAppointmentLinkVisibility', 'NoticeConfig', {
                suppress: s.suppress,
                confirmAssessments: s.booking,
                automaticFollowup: s.followup,
                includeSurvey: s.survey,
                companyEmail: s.email,
                officePhone: s.officePhone || null,
              })
            )
          }
        >
          Save communication settings
        </button>
      </fieldset>
      <fieldset disabled={busy}>
        <legend>Scheduled reminders</legend>
        <label>
          Appointment type
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="visit">Visit</option>
            <option value="assessment">Assessment</option>
          </select>
        </label>
        {rules.map((r) => (
          <div key={r.slot}>
            <label>
              <input
                type="checkbox"
                checked={r.enabled}
                onChange={(e) => change(r, 'enabled', e.target.checked)}
              />
              Reminder {r.slot}
            </label>
            <label>
              Channel
              <select value={r.channel} onChange={(e) => change(r, 'channel', e.target.value)}>
                <option value="email">Email</option>
                <option value="sms">SMS</option>
              </select>
            </label>
            <label>
              Minutes before appointment
              <input
                type="number"
                min={0}
                max={129600}
                value={r.offsetMinutes}
                onChange={(e) => change(r, 'offsetMinutes', Number(e.target.value))}
              />
            </label>
            <label>
              Fixed local send time (optional)
              <input
                type="time"
                value={r.localTime ?? ''}
                onChange={(e) => change(r, 'localTime', e.target.value || null)}
              />
            </label>
          </div>
        ))}
        <p>Anytime SMS reminders need a fixed local send time.</p>
        <button
          onClick={() =>
            save(() =>
              mutation('scheduleAppointmentReminders', 'NoticeRules', {
                kind,
                rules: rules.map(({ kind: _, ...r }) => r),
              })
            )
          }
        >
          Save reminders
        </button>
      </fieldset>
      <fieldset disabled={busy}>
        <legend>Message templates</legend>
        <label>
          Message type
          <select value={templateKind} onChange={(e) => setTemplateKind(e.target.value)}>
            {['booking', 'reminder', 'reschedule', 'on_my_way', 'followup', 'general'].map((x) => (
              <option key={x} value={x}>
                {titleCase(x)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Delivery channel
          <select value={medium} onChange={(e) => setMedium(e.target.value)}>
            <option value="email">Email</option>
            <option value="sms">SMS</option>
          </select>
        </label>
        {medium === 'email' && (
          <label>
            Subject
            <input value={subject} onChange={(e) => setSubject(e.target.value)} />
          </label>
        )}
        <label>
          Message
          <textarea value={templateBody} onChange={(e) => setTemplateBody(e.target.value)} />
        </label>
        <label>
          Add variable
          <select value="" onChange={(e) => setTemplateBody((x) => x + '{{' + e.target.value + '}}')}>
            <option value="">Choose a variable</option>
            {[
              'client_name',
              'contact_name',
              'business_name',
              'appointment_day',
              'appointment_time',
              'job_title',
              'eta_minutes',
              'callback_number',
            ].map((x) => (
              <option value={x} key={x}>
                {titleCase(x)}
              </option>
            ))}
          </select>
        </label>
        <button
          disabled={!templateBody}
          onClick={() =>
            save(() =>
              mutation('setServiceNoticeTemplate', 'NoticeTemplate', {
                kind: templateKind,
                channel: medium,
                subject: subject || null,
                body: templateBody,
              })
            )
          }
        >
          Save template
        </button>
      </fieldset>
      <fieldset disabled={busy}>
        <legend>Reply routing</legend>
        <label>
          Work type
          <select value={work} onChange={(e) => setWork(e.target.value)}>
            {['visit', 'assessment', 'job', 'quote', 'invoice', 'general'].map((x) => (
              <option key={x} value={x}>
                {titleCase(x)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Reply recipient
          <select value={recipient} onChange={(e) => setRecipient(e.target.value)}>
            <option value="company">Company mailbox</option>
            {work !== 'general' && (
              <>
                <option value="sender">Original sender</option>
                {team.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.displayName}
                  </option>
                ))}
              </>
            )}
          </select>
        </label>
        <button
          onClick={() =>
            save(() =>
              mutation('setReplyRouting', 'NoticeRouting', {
                workType: work,
                company: work === 'general' || recipient === 'company',
                memberId:
                  !['sender', 'company'].includes(recipient) && work !== 'general' ? recipient : null,
              })
            )
          }
        >
          Save reply routing
        </button>
      </fieldset>
      <p role="status">{status}</p>
    </section>
  );
}
