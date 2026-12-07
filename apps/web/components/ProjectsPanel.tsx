'use client';
import { RecordPicker } from './RecordPicker';
import { useOffice } from './workspace/OfficeContext';
import {useWebLocale} from './WebLocale';
import { useState } from 'react';
import { amount, minor, today, val } from './workforce/model';
import { Choices, OperationForm, usePanelQuery } from './enterprise-forms';
import { titleCase } from '../lib/staff';

type Project = {
  id: string;
  projectNumber: string;
  clientId: string;
  name: string;
  currency: string;
  status: string;
  phases: { jobId: string; phaseName: string; budgetMinor: string }[];
};
type Directory = {listCommercialProjects:Project[]};
const directory = `{listCommercialProjects{id projectNumber clientId name currency status phases{jobId phaseName budgetMinor}}}`;
export function ProjectsPanel() {
  const {t}=useWebLocale();
  const { card } = useOffice();
  const { data, error, refresh } = usePanelQuery<Directory>(directory),
    [selected, select] = useState('');
  const rows = data?.listCommercialProjects ?? [],
    p = rows.find((r) => r.id === selected) ?? rows[0];
  return (
    <main className="panel">
      <h1>{t("Commercial projects")}</h1>
      {error && <p role="alert">{error}</p>}
      <details>
        <summary>{t("Create project")}</summary>
        <OperationForm
          name="createCommercialProject"
          type="CommercialProjectInput"
          label={t("Create project")}
          after={async (id) => {
            select(id);
            await refresh();
          }}
          input={(f) => ({
            name: val(f, 'name'),
            projectNumber: val(f, 'number'),
            clientId: val(f, 'client'),
            currency: val(f, 'currency'),
            contractValueMinor: minor(val(f, 'value'), val(f, 'currency')),
            retainageBps: Math.round(Number(val(f, 'rate')) * 100),
          })}
        >
          <label>
            {t("Project number")}
            <input required name="number" />
          </label>
          <label>
            {t("Project name")}
            <input required name="name" />
          </label>
          <RecordPicker name="client" kind="client" required label={t('Customer')} />
          <label>
            {t("Currency")}
            <input required name="currency" pattern="[A-Z]{3}" defaultValue={card?.currency} />
          </label>
          <label>
            {t("Contract value")}
            <input required inputMode="decimal" name="value" />
          </label>
          <label>
            {t("Retainage (%)")}
            <input type="number" name="rate" min="0" max="50" step=".01" defaultValue="0" />
          </label>
        </OperationForm>
      </details>
      {p ? (
        <>
          <label>
            {t("Project")}
            <select value={p.id} onChange={(e) => select(e.target.value)}>
              {rows.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.projectNumber} · {r.name}
                </option>
              ))}
            </select>
          </label>
          <ProjectDetails key={p.id} project={p} refreshDirectory={refresh} />
        </>
      ) : (
        data && <p>{t("No projects yet.")}</p>
      )}
    </main>
  );
}

const wipFields = {
  revisedContractMinor: 'Revised contract',
  estimatedCostMinor: 'Estimated cost',
  actualCostMinor: 'Cost to date',
  earnedRevenueMinor: 'Earned revenue',
  billedToDateMinor: 'Billed to date',
  underbillingMinor: 'Underbilling',
  overbillingMinor: 'Overbilling',
  retainageHeldMinor: 'Retainage held',
};
type SovLine = {
  id: string;
  position: number;
  item_code: string;
  description: string;
  scheduled_value_minor: string;
  previous_billed_minor: string;
  materials_stored_minor: string;
  percent_complete: string;
};
type Details = {
  sovWorkspace: { lines: SovLine[]; contacts: { id: string; name: string }[] };
  listProjectInvoices: {
    id: string;
    number: string;
    totalMinor: string;
    hasSov: boolean;
    isRelease: boolean;
  }[];
  projectWipReport: Record<keyof typeof wipFields, string> & { percentCompleteBps: number };
  listProjectRetainage: { id: string; number: string; sourceInvoiceId: string; heldMinor: string }[];
  listProjectLienWaivers: {
    id: string;
    waiverKind: string;
    throughDate: string;
    amountMinor: string;
    status: string;
    signedByName: string | null;
    signedByMemberId: string | null;
    deliveries: {contactId:string; name:string; deliveredAt:string}[];
  }[];
};
const detail = `query($i:CommercialProjectKey!){sovWorkspace(input:$i) projectWipReport(input:$i){${Object.keys(wipFields).join(' ')} percentCompleteBps}
 listProjectRetainage(input:$i){id number sourceInvoiceId heldMinor}
 listProjectInvoices(input:$i){id number totalMinor isRelease hasSov}
 listProjectLienWaivers(input:$i){id waiverKind throughDate amountMinor status signedByName signedByMemberId deliveries{contactId name deliveredAt}}}`;
function ProjectDetails({
  project: p,
  refreshDirectory,
}: {
  project: Project;
  refreshDirectory: () => Promise<void>;
}) {
  const {t}=useWebLocale();
  const { data, error, refresh } = usePanelQuery<Details>(detail, { i: { projectId: p.id } });
  const billing = (f: FormData) => ({
    projectId: p.id,
    amountMinor: minor(val(f, 'amount'), p.currency),
    issuedOn: val(f, 'issued'),
    dueOn: val(f, 'due'),
  });
  const dates = (
    <>
      <label>
        {t("Amount")} ({p.currency})<input name="amount" required inputMode="decimal" />
      </label>
      <label>
        {t("Issue date")}
        <input name="issued" type="date" required defaultValue={today()} />
      </label>
      <label>
        {t("Due date")}
        <input name="due" type="date" required defaultValue={today()} />
      </label>
    </>
  );
  const [lineId, selectLine] = useState('');
  const line = data?.sovWorkspace.lines.find((l) => l.id === lineId);
  const displayMinor = (value: string | undefined) => {
    const places =
      new Intl.NumberFormat('en', { style: 'currency', currency: p.currency }).resolvedOptions()
        .maximumFractionDigits ?? 2;
    return value ? (Number(value) / 10 ** places).toFixed(places) : '';
  };
  const holds = data?.listProjectRetainage ?? [];
  return (
    <section>
      <h2>{p.name}</h2>
      {error && <p role="alert">{error}</p>}
      <OperationForm
        name="updateCommercialProject"
        type="CommercialProjectUpdate"
        label={t('Update status')}
        after={refreshDirectory}
        input={(f) => ({ projectId: p.id, status: val(f, 'status') })}
      >
        <label>
          {t('Status')}
          <select name="status" defaultValue={p.status}>
            {['planning', 'active', 'on_hold', 'completed', 'closed'].map((s) => (
              <option key={s} value={s}>
                {t(titleCase(s))}
              </option>
            ))}
          </select>
        </label>
      </OperationForm>
      <h3>{t('Work in progress')}</h3>
      {data && (
        <dl>
          <dt>{t('Percent complete')}</dt>
          <dd>{data.projectWipReport.percentCompleteBps / 100}%</dd>
          {Object.entries(wipFields).map(([k, label]) => (
            <div key={k}>
              <dt>{t(label)}</dt>
              <dd>{amount(data.projectWipReport[k as keyof typeof wipFields], p.currency)}</dd>
            </div>
          ))}
        </dl>
      )}
      <h3>{t('Job phases')}</h3>
      <ul>
        {p.phases.map((phase) => (
          <li key={phase.jobId}>
            <a href={'/jobs/' + phase.jobId}>{phase.phaseName}</a> · {amount(phase.budgetMinor, p.currency)}
          </li>
        ))}
      </ul>
      <details>
        <summary>{t('Link a phase')}</summary>
        <OperationForm
          name="linkProjectJob"
          type="CommercialPhaseInput"
          label={t('Link job')}
          after={async () => {
            await Promise.all([refresh(), refreshDirectory()]);
          }}
          input={(f) => ({
            projectId: p.id,
            jobId: val(f, 'job'),
            phaseName: val(f, 'phase'),
            phasePosition: Number(val(f, 'position')),
            budgetMinor: minor(val(f, 'budget'), p.currency),
          })}
        >
          <RecordPicker name="job" kind="job" required label={t('Job')} clientId={p.clientId} currency={p.currency} />
          <label>
            {t('Phase name')}
            <input name="phase" required />
          </label>
          <label>
            {t('Phase position')}
            <input name="position" required type="number" min="1" defaultValue={p.phases.length + 1} />
          </label>
          <label>
            {t('Budget')} ({p.currency})<input name="budget" required inputMode="decimal" />
          </label>
        </OperationForm>
      </details>
      <h3>{t('Schedule of values')}</h3>
      <label>
        {t('Line item')}{' '}
        <select value={lineId} onChange={(e) => selectLine(e.target.value)}>
          <option value="">{t('Add line')}</option>
          {data?.sovWorkspace.lines.map((l) => (
            <option key={l.id} value={l.id}>
              {l.item_code} · {l.description} · {l.percent_complete}%
            </option>
          ))}
        </select>
      </label>
      <OperationForm
        key={lineId}
        name="saveSovLine"
        type="SovLineInput"
        label={t('Save line')}
        after={async () => {
          selectLine('');
          await refresh();
        }}
        input={(f) => ({
          projectId: p.id,
          id: lineId || null,
          position: Number(val(f, 'position')),
          code: val(f, 'code'),
          description: val(f, 'description'),
          scheduled: minor(val(f, 'scheduled'), p.currency),
          percentBps: Math.round(Number(val(f, 'percent')) * 100),
          stored: minor(val(f, 'stored'), p.currency),
        })}
      >
        <label>
          {t('Position')}{' '}
          <input
            type="number"
            required
            min="1"
            name="position"
            defaultValue={line?.position ?? (data?.sovWorkspace.lines.length ?? 0) + 1}
          />
        </label>
        <label>
          {t('Item code')} <input required name="code" defaultValue={line?.item_code} />
        </label>
        <label>
          {t('Description')} <input required name="description" defaultValue={line?.description} />
        </label>
        <label>
          {t('Scheduled value')} ({p.currency})
          <input
            required
            name="scheduled"
            inputMode="decimal"
            defaultValue={displayMinor(line?.scheduled_value_minor)}
          />
        </label>
        <label>
          {t('Total complete including stored materials (%)')}{' '}
          <input
            required
            name="percent"
            type="number"
            min="0"
            max="100"
            step=".01"
            defaultValue={line?.percent_complete ?? 0}
          />
        </label>
        <label>
          {t('Stored materials this period')} ({p.currency})
          <input
            required
            name="stored"
            inputMode="decimal"
            defaultValue={displayMinor(line?.materials_stored_minor) || '0'}
          />
        </label>
      </OperationForm>
      {line?.previous_billed_minor === '0' && (
        <OperationForm
          name="deleteSovLine" confirmRecord={line.item_code + ' · ' + line.description}
          type="DeleteSovInput"
          label={t('Remove unbilled line')}
          input={() => ({ projectId: p.id, id: line.id })}
          after={async () => {
            selectLine('');
            await refresh();
          }}
        />
      )}
      {!!data?.sovWorkspace.lines.length && (
        <OperationForm
          name="issueProjectProgressInvoice"
          type="ProjectProgressInput"
          label={t('Issue schedule of values draw')}
          after={refresh}
          input={(f) => ({ projectId: p.id, useSov: true, issuedOn: val(f, 'issued'), dueOn: val(f, 'due') })}
        >
          <label>
            {t('Issue date')} <input required name="issued" type="date" defaultValue={today()} />
          </label>
          <label>
            {t('Due date')} <input required name="due" type="date" defaultValue={today()} />
          </label>
        </OperationForm>
      )}
      <h3>{t('Progress billing')}</h3>
      <ul>
        {data?.listProjectInvoices.map((v) => (
          <li key={v.id}>
            <a href={'/billing?invoice=' + v.id}>{v.number}</a> · {v.isRelease ? t('Retainage release') : t('Progress draw')} ·{' '}
            {amount(v.totalMinor, p.currency)}{' '}
            {v.hasSov && <a href={'/api/projects/aia/' + v.id}>{t('Download G702/G703 PDF')}</a>}
          </li>
        ))}
      </ul>
      <OperationForm
        name="issueProjectProgressInvoice"
        type="ProjectProgressInput"
        label={t('Issue progress invoice')}
        after={refresh}
        input={billing}
      >
        {dates}
      </OperationForm>
      {holds.some((h) => h.heldMinor !== '0') && (
        <details>
          <summary>{t('Release retainage')}</summary>
          <OperationForm
            name="releaseProjectRetainage"
            type="ProjectReleaseInput"
            label={t('Issue release invoice')}
            after={refresh}
            input={(f) => ({ ...billing(f), retainageEntryId: val(f, 'entry') })}
          >
            <Choices
              name="entry"
              label={t('Original invoice')}
              options={holds
                .filter((h) => h.heldMinor !== '0')
                .map((h) => ({
                  id: h.id,
                  name: h.number + ' · ' + t('Retainage held') + ' · ' + amount(h.heldMinor, p.currency),
                }))}
            />
            {dates}
          </OperationForm>
        </details>
      )}
      <h3>{t('Lien waivers')}</h3>
      <ul>
        {data?.listProjectLienWaivers.map((w) => (
          <li key={w.id}>
            {t(titleCase(w.waiverKind))} {t('through')} {w.throughDate} · {amount(w.amountMinor, p.currency)}{' '}
            · {w.signedByName ?? w.status}
            <a href={'/api/projects/lien/' + w.id}>{t('Download lien waiver PDF')}</a>
            {['draft','sent'].includes(w.status) && <OperationForm name="signProjectLienWaiver" type="ProjectWaiverSignature"
              label={t('Sign & execute lien waiver')} after={refresh}
              input={f=>({waiverId:w.id,signedByName:val(f,'officer').trim(),signatureData:val(f,'officer').trim()})}>
              <label>{t('Officer name')} <input name="officer" required maxLength={200}/></label>
              <label><input type="checkbox" required/> {t('I am authorized to sign and execute this lien waiver.')}</label>
            </OperationForm>}
            {w.deliveries.map(d => <p key={d.contactId}>{t('Delivered to')} {d.name} · {new Date(d.deliveredAt).toLocaleDateString()}</p>)}
            {w.status === 'signed' && w.signedByMemberId && (
              <OperationForm
                name="sendLienWaiver"
                type="SendLienInput"
                label={t('Deliver executed waiver')}
                after={refresh}
                input={(f) => ({ waiverId: w.id, contactId: val(f, 'contact') })}
              >
                <Choices name="contact" label={t('Send to')} options={data?.sovWorkspace.contacts ?? []} />
              </OperationForm>
            )}
          </li>
        ))}
      </ul>
      <details>
        <summary>{t('Create waiver')}</summary>
        <OperationForm
          name="createProjectLienWaiver"
          type="ProjectWaiverInput"
          label={t('Create waiver')}
          after={refresh}
          input={(f) => ({
            projectId: p.id,
            invoiceId: val(f, 'invoice') || null,
            waiverKind: val(f, 'kind'),
            throughDate: val(f, 'through'),
            amountMinor: minor(val(f, 'amount'), p.currency),
          })}
        >
          <Choices
            name="kind"
            label={t('Waiver type')}
            options={[
              'conditional_progress',
              'unconditional_progress',
              'conditional_final',
              'unconditional_final',
            ].map((id) => ({ id, name: t(titleCase(id)) }))}
          />
          <Choices
            name="invoice"
            label={t('Invoice (optional)')}
            optional
            options={data?.listProjectInvoices.map((v) => ({ id: v.id, name: v.number })) ?? []}
          />
          <label>
            {t('Through date')}
            <input required type="date" name="through" defaultValue={today()} />
          </label>
          <label>
            {t('Waiver amount')} ({p.currency})<input required name="amount" inputMode="decimal" />
          </label>
        </OperationForm>
      </details>
    </section>
  );
}
