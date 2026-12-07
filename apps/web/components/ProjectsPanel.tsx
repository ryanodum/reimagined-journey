'use client';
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
type Job = { id: string; title: string; clientId: string; currency: string };
type Directory = {
  listCommercialProjects: Project[];
  clientDirectory: { id: string; displayName: string }[];
  jobs: Job[];
};
const directory = `{listCommercialProjects{id projectNumber clientId name currency status phases{jobId phaseName budgetMinor}}
  clientDirectory(limit:100){id displayName} jobs(limit:100){id title clientId currency}}`;
export function ProjectsPanel() {
  const { data, error, refresh } = usePanelQuery<Directory>(directory),
    [selected, select] = useState('');
  const rows = data?.listCommercialProjects ?? [],
    p = rows.find((r) => r.id === selected) ?? rows[0];
  return (
    <main className="panel">
      <h1>Commercial projects</h1>
      {error && <p role="alert">{error}</p>}
      <details>
        <summary>Create project</summary>
        <OperationForm
          name="createCommercialProject"
          type="CommercialProjectInput"
          label="Create project"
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
            Project number
            <input required name="number" />
          </label>
          <label>
            Project name
            <input required name="name" />
          </label>
          <Choices
            name="client"
            label="Customer"
            options={(data?.clientDirectory ?? []).map((c) => ({ id: c.id, name: c.displayName }))}
          />
          <label>
            Currency
            <input required name="currency" pattern="[A-Z]{3}" defaultValue="USD" />
          </label>
          <label>
            Contract value
            <input required inputMode="decimal" name="value" />
          </label>
          <label>
            Retainage (%)
            <input type="number" name="rate" min="0" max="50" step=".01" defaultValue="0" />
          </label>
        </OperationForm>
      </details>
      {p ? (
        <>
          <label>
            Project
            <select value={p.id} onChange={(e) => select(e.target.value)}>
              {rows.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.projectNumber} · {r.name}
                </option>
              ))}
            </select>
          </label>
          <ProjectDetails key={p.id} project={p} jobs={data!.jobs} refreshDirectory={refresh} />
        </>
      ) : (
        data && <p>No projects yet.</p>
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
type Details = {
  listProjectInvoices: { id: string; number: string; totalMinor: string; isRelease: boolean }[];
  projectWipReport: Record<keyof typeof wipFields, string> & { percentCompleteBps: number };
  listProjectRetainage: { id: string; number: string; sourceInvoiceId: string; heldMinor: string }[];
  listProjectLienWaivers: {
    id: string;
    waiverKind: string;
    throughDate: string;
    amountMinor: string;
    status: string;
    signedByName: string | null;
  }[];
};
const detail = `query($i:CommercialProjectKey!){projectWipReport(input:$i){${Object.keys(wipFields).join(' ')} percentCompleteBps}
 listProjectRetainage(input:$i){id number sourceInvoiceId heldMinor}
 listProjectInvoices(input:$i){id number totalMinor isRelease}
 listProjectLienWaivers(input:$i){id waiverKind throughDate amountMinor status signedByName}}`;
function ProjectDetails({
  project: p,
  jobs,
  refreshDirectory,
}: {
  project: Project;
  jobs: Job[];
  refreshDirectory: () => Promise<void>;
}) {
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
        Amount ({p.currency})<input name="amount" required inputMode="decimal" />
      </label>
      <label>
        Issue date
        <input name="issued" type="date" required defaultValue={today()} />
      </label>
      <label>
        Due date
        <input name="due" type="date" required defaultValue={today()} />
      </label>
    </>
  );
  const holds = data?.listProjectRetainage ?? [];
  return (
    <section>
      <h2>{p.name}</h2>
      {error && <p role="alert">{error}</p>}
      <OperationForm
        name="updateCommercialProject"
        type="CommercialProjectUpdate"
        label="Update status"
        after={refreshDirectory}
        input={(f) => ({ projectId: p.id, status: val(f, 'status') })}
      >
        <label>
          Status
          <select name="status" defaultValue={p.status}>
            {['planning', 'active', 'on_hold', 'completed', 'closed'].map((s) => (
              <option key={s} value={s}>
                {titleCase(s)}
              </option>
            ))}
          </select>
        </label>
      </OperationForm>
      <h3>Work in progress</h3>
      {data && (
        <dl>
          <dt>Percent complete</dt>
          <dd>{data.projectWipReport.percentCompleteBps / 100}%</dd>
          {Object.entries(wipFields).map(([k, label]) => (
            <div key={k}>
              <dt>{label}</dt>
              <dd>{amount(data.projectWipReport[k as keyof typeof wipFields], p.currency)}</dd>
            </div>
          ))}
        </dl>
      )}
      <h3>Job phases</h3>
      <ul>
        {p.phases.map((phase) => (
          <li key={phase.jobId}>
            <a href={'/jobs/' + phase.jobId}>{phase.phaseName}</a> · {amount(phase.budgetMinor, p.currency)}
          </li>
        ))}
      </ul>
      <details>
        <summary>Link a phase</summary>
        <OperationForm
          name="linkProjectJob"
          type="CommercialPhaseInput"
          label="Link job"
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
          <Choices
            name="job"
            label="Job"
            options={jobs
              .filter((j) => j.clientId === p.clientId && j.currency === p.currency)
              .map((j) => ({ id: j.id, name: j.title }))}
          />
          <label>
            Phase name
            <input name="phase" required />
          </label>
          <label>
            Phase position
            <input name="position" required type="number" min="1" defaultValue={p.phases.length + 1} />
          </label>
          <label>
            Budget ({p.currency})<input name="budget" required inputMode="decimal" />
          </label>
        </OperationForm>
      </details>
      <h3>Progress billing</h3>
      <ul>
        {data?.listProjectInvoices.map((v) => (
          <li key={v.id}>
            {v.number} · {v.isRelease ? 'Retainage release' : 'Progress draw'} ·{' '}
            {amount(v.totalMinor, p.currency)}
          </li>
        ))}
      </ul>
      <OperationForm
        name="issueProjectProgressInvoice"
        type="ProjectProgressInput"
        label="Issue progress invoice"
        after={refresh}
        input={billing}
      >
        {dates}
      </OperationForm>
      {holds.some((h) => h.heldMinor !== '0') && (
        <details>
          <summary>Release retainage</summary>
          <OperationForm
            name="releaseProjectRetainage"
            type="ProjectReleaseInput"
            label="Issue release invoice"
            after={refresh}
            input={(f) => ({ ...billing(f), retainageEntryId: val(f, 'entry') })}
          >
            <Choices
              name="entry"
              label="Original invoice"
              options={holds
                .filter((h) => h.heldMinor !== '0')
                .map((h) => ({
                  id: h.id,
                  name: h.number + ' · ' + amount(h.heldMinor, p.currency) + ' held',
                }))}
            />
            {dates}
          </OperationForm>
        </details>
      )}
      <h3>Lien waivers</h3>
      <ul>
        {data?.listProjectLienWaivers.map((w) => (
          <li key={w.id}>
            {titleCase(w.waiverKind)} through {w.throughDate} · {amount(w.amountMinor, p.currency)} ·{' '}
            {w.signedByName ?? w.status}
            {w.status === 'draft' && (
              <OperationForm
                name="signProjectLienWaiver"
                type="ProjectWaiverSignature"
                label="Sign waiver"
                after={refresh}
                input={(f) => ({
                  waiverId: w.id,
                  signedByName: val(f, 'signer'),
                  signatureData: val(f, 'signature'),
                })}
              >
                <label>
                  Signer name
                  <input required name="signer" />
                </label>
                <label>
                  Type your signature
                  <input required name="signature" />
                </label>
              </OperationForm>
            )}
          </li>
        ))}
      </ul>
      <details>
        <summary>Create waiver</summary>
        <OperationForm
          name="createProjectLienWaiver"
          type="ProjectWaiverInput"
          label="Create waiver"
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
            label="Waiver type"
            options={[
              'conditional_progress',
              'unconditional_progress',
              'conditional_final',
              'unconditional_final',
            ].map((id) => ({ id, name: titleCase(id) }))}
          />
          <Choices
            name="invoice"
            label="Invoice (optional)"
            optional
            options={data?.listProjectInvoices.map((v) => ({ id: v.id, name: v.number })) ?? []}
          />
          <label>
            Through date
            <input required type="date" name="through" defaultValue={today()} />
          </label>
          <label>
            Waiver amount ({p.currency})<input required name="amount" inputMode="decimal" />
          </label>
        </OperationForm>
      </details>
    </section>
  );
}
