import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import type { DayVisit } from '../../../../packages/contracts/src/field-offline';
import { FieldText as Text } from '../FieldText';
import { Button, Heading, Input, Notice, s } from '../ui';
import { describe, graph } from '../transport';
import { t } from '../locale';
import { money, fromMoney, minorText, reusableCommand } from '../quotes';
import { MobilePricebookPicker } from '../QuotePickers';

type Choice = { id: string; name: string };
function useQuery<T>(query: string, id: string, revision = 0) {
  const [data, setData] = useState<T>(),
    [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setData(undefined);
    setError('');
    graph<T>(query, { id })
      .then((r) => {
        if (live) setData(r);
      })
      .catch((e) => {
        if (live) setError(describe(e));
      });
    return () => {
      live = false;
    };
  }, [id, query, revision]);
  return { data, error };
}
function useAction() {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const pending = useRef(false),
    key = useRef(reusableCommand());
  async function run(fn: () => Promise<void>, success: string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await fn();
      key.current = reusableCommand();
      setNotice(t(success));
    } catch (e) {
      setError(describe(e));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return {
    busy,
    key,
    run,
    feedback: (
      <>
        <Notice error text={error} />
        <Notice text={notice} />
      </>
    ),
  };
}
function Choices({
  label,
  items,
  value,
  onChange,
}: {
  label: string;
  items: Choice[];
  value: string;
  onChange: (id: string) => void;
}) {
  return (
    <View>
      <Text style={s.strong}>{t(label)}</Text>
      {items.map((c) => (
        <Button key={c.id} variant={value === c.id ? 'primary' : 'secondary'} onPress={() => onChange(c.id)}>
          {c.name}
        </Button>
      ))}
      {!items.length && <Text>{t('No available choices')}</Text>}
    </View>
  );
}
type Line = {
  id?: string;
  catalogItemId?: string;
  description: string;
  quantity: string;
  unitPriceMinor: string | null;
};
type Job = {
  id: string;
  clientId: string;
  propertyId: string;
  version: number;
  currency: string;
  canEdit: boolean;
  canPrice: boolean;
  lines: Line[];
};
const jobFields =
  'id clientId propertyId version currency canEdit canPrice lines{id description quantity unitPriceMinor}';
const tabs = ['Job billing', 'Equipment', 'Memberships', 'Treatments'] as const;
export function VisitServices({
  visit,
  memberId,
  pendingParts,
  checkBilling,
}: {
  visit: DayVisit;
  memberId: string;
  pendingParts: boolean;
  checkBilling: () => Promise<void>;
}) {
  const [tab, setTab] = useState<(typeof tabs)[number] | null>(null);
  return (
    <View style={s.panel}>
      <Heading small>{t('Visit services')}</Heading>
      <View style={s.row}>
        {tabs.map((v) => (
          <Button
            key={v}
            variant={tab === v ? 'primary' : 'secondary'}
            onPress={() => setTab(tab === v ? null : v)}
          >
            {t(v)}
          </Button>
        ))}
      </View>
      {tab && (
        <VisitService
          key={tab}
          tab={tab}
          visit={visit}
          memberId={memberId}
          pendingParts={pendingParts}
          checkBilling={checkBilling}
        />
      )}
    </View>
  );
}
function VisitService({
  tab,
  visit,
  memberId,
  pendingParts,
  checkBilling,
}: {
  tab: (typeof tabs)[number];
  visit: DayVisit;
  memberId: string;
  pendingParts: boolean;
  checkBilling: () => Promise<void>;
}) {
  const { data, error } = useQuery<{ job: Job }>(
    'query($id:ID!){job(id:$id){' + jobFields + '}}',
    visit.jobId,
  );
  if (!data) return <Notice error={!!error} text={error || t('Loading...')} />;
  switch (tab) {
    case 'Job billing':
      return (
        <JobBilling
          initial={data.job}
          day={visit.localDay}
          pendingParts={pendingParts}
          checkBilling={checkBilling}
        />
      );
    case 'Equipment':
      return <Equipment job={data.job} visit={visit} />;
    case 'Memberships':
      return <Memberships client={data.job.clientId} day={visit.localDay} />;
    case 'Treatments':
      return <Treatment job={visit.jobId} member={memberId} />;
  }
}
function JobBilling({ initial, day,pendingParts,checkBilling }: { initial: Job; day: string; pendingParts:boolean;checkBilling:()=>Promise<void> }) {
  const [job, setJob] = useState(initial),
    [lines, setLines] = useState(initial.lines),
    [invoice, setInvoice] = useState('');
  const action = useAction(),
    dirty = lines !== job.lines;
  const permission = useQuery<{ financialChoices: { items: (Choice & {invoiceState?: string})[] } }>(
    'query($id:ID!){financialChoices(input:{kind:"jobs",purpose:"create",id:$id,first:1})}',
    job.id,
  );
  const billing = permission.data?.financialChoices.items.find(item => item.id === job.id);
  const edit = job.canEdit && job.canPrice;
  function change(index: number, patch: Partial<Line>) {
    setLines(lines.map((l, i) => (i === index ? { ...l, ...patch } : l)));
  }
  return (
    <View style={s.stack}>
      {lines.map((l, i) => (
        <View key={l.id ?? i} style={s.panel}>
          <Input
            label={t('Description')}
            value={l.description}
            editable={edit}
            onChangeText={(description) => change(i, { description })}
          />
          <Input
            label={t('Quantity')}
            value={l.quantity}
            editable={edit}
            keyboardType="decimal-pad"
            onChangeText={(quantity) => change(i, { quantity })}
          />
          {job.canPrice && (
            <LinePrice
              minor={l.unitPriceMinor ?? '0'}
              currency={job.currency}
              edit={edit}
              save={(unitPriceMinor) => change(i, { unitPriceMinor })}
            />
          )}
        </View>
      ))}
      {edit && (
        <>
          <MobilePricebookPicker
            jobId={job.id}
            clientId={job.clientId}
            currency={job.currency}
            onSelect={(i) =>
              setLines([
                ...lines,
                { catalogItemId: i.id, description: i.name, quantity: '1', unitPriceMinor: i.unitPriceMinor },
              ])
            }
          />
          <Button
            disabled={action.busy || !dirty}
            onPress={() =>
              void action.run(async () => {
                const input = { jobId: job.id, expectedVersion: job.version, lines };
                const r = await graph<{ reviseJob: Job }>(
                  'mutation($input:ReviseJobInput!){reviseJob(input:$input){' + jobFields + '}}',
                  { input: { ...input, requestId: action.key.current(input) } },
                );
                setJob(r.reviseJob);
                setLines(r.reviseJob.lines);
              }, 'Job lines saved')
            }
          >
            {t('Save job lines')}
          </Button>
        </>
      )}
      <Notice text={permission.error} error />
      {billing?.invoiceState && (
        <Notice
          text={t(
            billing.invoiceState === 'recurring'
              ? 'This job has a recurring billing schedule.'
              : 'This job already has an invoice.',
          )}
        />
      )}
      {pendingParts && <Notice text={t('Sync queued parts first')} />}
      {billing && !billing.invoiceState && (
        <Button
          disabled={action.busy || dirty || pendingParts || !!invoice || !lines.length}
          onPress={() =>
            void action.run(async () => {
              await checkBilling();
              const fresh = await graph<{ job: Job }>('query($id:ID!){job(id:$id){' + jobFields + '}}', {
                id: job.id,
              });
              if (
                fresh.job.version !== job.version ||
                JSON.stringify(fresh.job.lines) !== JSON.stringify(lines)
              ) {
                setJob(fresh.job);
                setLines(fresh.job.lines);
                throw new Error(t('Job lines changed. Review the refreshed lines before issuing.'));
              }
              await checkBilling();
              const input = {
                requireUnbilledJob: true,
                jobId: job.id,
                clientId: job.clientId,
                issuedOn: day,
                currency: job.currency,
              };
              const r = await graph<{ issueFinancialInvoice: { number: string } }>(
                'mutation($input:FinancialIssue!){issueFinancialInvoice(input:$input)}',
                { input: { ...input, commandId: action.key.current(input) } },
              );
              setInvoice(r.issueFinancialInvoice.number);
            }, 'Invoice issued')
          }
        >
          {t('Issue invoice from saved lines')}
        </Button>
      )}
      {invoice && <Text>{t('Invoice') + ' ' + invoice}</Text>}
      {action.feedback}
    </View>
  );
}
function LinePrice({
  minor,
  currency,
  edit,
  save,
}: {
  minor: string;
  currency: string;
  edit: boolean;
  save: (v: string) => void;
}) {
  const [value, setValue] = useState(minorText(minor, currency)),
    [error, setError] = useState('');
  return (
    <View>
      <Input
        label={t('Unit price') + ' (' + currency + ')'}
        value={value}
        editable={edit}
        keyboardType="decimal-pad"
        onChangeText={(v) => {
          setValue(v);
          try {
            save(fromMoney(v, currency, true));
            setError('');
          } catch (e) {
            save('');
            setError(describe(e));
          }
        }}
      />
      <Notice text={error} error />
    </View>
  );
}
function Equipment({ job, visit }: { job: Job; visit: DayVisit }) {
  const [revision, setRevision] = useState(0),
    [chosen, setChosen] = useState(''),
    [kind, setKind] = useState('maintenance'),
    [description, setDescription] = useState('');
  const action = useAction();
  type Unit = {
    id: string;
    model: string;
    serialNumber: string;
    history: { id: string; performedOn: string; description: string }[];
  };
  const { data, error } = useQuery<{ listPropertyEquipment: Unit[]; propertyEquipmentEditable: boolean }>(
    'query($id:ID!){propertyEquipmentEditable(propertyId:$id) listPropertyEquipment(propertyId:$id){id model serialNumber history{id performedOn description}}}',
    job.propertyId,
    revision,
  );
  return (
    <View style={s.stack}>
      <Notice text={error} error />
      {data && (
        <Choices
          label={t('Property equipment')}
          items={data.listPropertyEquipment.map((u) => ({
            id: u.id,
            name: u.model + ' / ' + u.serialNumber,
          }))}
          value={chosen}
          onChange={setChosen}
        />
      )}
      {data?.listPropertyEquipment
        .find((u) => u.id === chosen)
        ?.history.map((h) => (
          <Text key={h.id}>{h.performedOn + ' ' + h.description}</Text>
        ))}
      {data?.propertyEquipmentEditable && job.canEdit && (
        <>
          <Choices
            label={t('Service performed')}
            items={['maintenance', 'inspection', 'repair'].map((id) => ({ id, name: t(id) }))}
            value={kind}
            onChange={setKind}
          />
          <Input label={t('Service notes')} value={description} onChangeText={setDescription} />
          <Button
            disabled={!chosen || !description.trim() || action.busy}
            onPress={() =>
              void action.run(async () => {
                const input = {
                  jobId: job.id,
                  visitId: visit.id,
                  equipmentId: chosen,
                  eventKind: kind,
                  description,
                };
                await graph(
                  'mutation($input:EquipmentServiceInput!){recordEquipmentService(input:$input){id}}',
                  { input: { ...input, requestId: action.key.current(input) } },
                );
                setDescription('');
                setRevision((v) => v + 1);
              }, 'Service recorded')
            }
          >
            {t('Record equipment service')}
          </Button>
        </>
      )}
      {action.feedback}
    </View>
  );
}
function Memberships({ client, day }: { client: string; day: string }) {
  const [revision, setRevision] = useState(0),
    [offer, setOffer] = useState('');
  const action = useAction();
  type Membership = {
    id: string;
    name: string;
    state: string;
    renewsOn: string;
    benefits: { id: string; serviceName: string; remainingQuantity: string }[];
  };
  type Offer = Choice & { active: boolean; feeMinor: string; currency: string; renewalPeriod: string };
  const { data, error } = useQuery<{
    canEnrollMembership: boolean;
    listClientMemberships: Membership[];
    listMembershipOffers: Offer[];
  }>(
    'query($id:ID!){canEnrollMembership listClientMemberships(clientId:$id){id name state renewsOn benefits{id serviceName remainingQuantity}} listMembershipOffers{id name active currency feeMinor renewalPeriod}}',
    client,
    revision,
  );
  const active = data?.listClientMemberships.filter((m) => m.state === 'active');
  return (
    <View style={s.stack}>
      <Notice text={error} error />
      {active?.map((m) => (
        <View key={m.id}>
          <Text style={s.strong}>{m.name + ' / ' + m.renewsOn}</Text>
          {m.benefits.map((b) => (
            <Text key={b.id}>
              {b.serviceName + ' / ' + (b.remainingQuantity ?? '0') + ' ' + t('remaining')}
            </Text>
          ))}
        </View>
      ))}
      {active?.length === 0 && <Text>{t('No active memberships')}</Text>}
      {data?.canEnrollMembership && (
        <>
          <Choices
            label={t('Membership offers')}
            value={offer}
            onChange={setOffer}
            items={data.listMembershipOffers
              .filter((o) => o.active)
              .map((o) => ({
                id: o.id,
                name: o.name + ' / ' + money(o.feeMinor, o.currency) + ' / ' + o.renewalPeriod,
              }))}
          />
          <Button
            disabled={!offer || action.busy}
            onPress={() =>
              void action.run(async () => {
                const input = { clientId: client, offerId: offer, startsOn: day, billInitialTerm: true };
                await graph(
                  'mutation($input:EnrollMembershipInput!){enrollClientMembership(input:$input){id}}',
                  { input: { ...input, requestId: action.key.current(input) } },
                );
                setOffer('');
                setRevision((r) => r + 1);
              }, 'Client enrolled')
            }
          >
            {t('Enroll and bill initial term')}
          </Button>
        </>
      )}
      {action.feedback}
    </View>
  );
}
function Treatment({ job, member }: { job: string; member: string }) {
  const { data, error } = useQuery<{
    treatmentChoices: {
      mixtures: Choice[];
      licenses: { id: string; number: string; holder: string; memberId: string | null }[];
    };
  }>(
    'query($id:ID!){treatmentChoices(jobId:$id){mixtures{id name} licenses{id number holder memberId}}}',
    job,
  );
  const [mix, setMix] = useState(''),
    [license, setLicense] = useState(''),
    [quantity, setQuantity] = useState(''),
    [unit, setUnit] = useState(''),
    [weather, setWeather] = useState(''),
    [method, setMethod] = useState(''),
    [area, setArea] = useState(''),
    [time, setTime] = useState(() => new Date().toISOString());
  const action = useAction();
  return (
    <View style={s.stack}>
      <Notice text={error} error />
      {data && (
        <>
          <Choices
            label={t('Registered product mixture')}
            items={data.treatmentChoices.mixtures}
            value={mix}
            onChange={setMix}
          />
          <Choices
            label={t('Applicator license')}
            items={data.treatmentChoices.licenses
              .filter((l) => !l.memberId || l.memberId === member)
              .map((l) => ({ id: l.id, name: l.holder + ' / ' + l.number }))}
            value={license}
            onChange={setLicense}
          />
          <Input label={t('Applied at (ISO date and time)')} value={time} onChangeText={setTime} />
          <Input
            label={t('Amount applied')}
            value={quantity}
            onChangeText={setQuantity}
            keyboardType="decimal-pad"
          />
          <Input label={t('Unit')} value={unit} onChangeText={setUnit} />
          <Input label={t('Weather conditions')} value={weather} onChangeText={setWeather} />
          <Input label={t('Application method')} value={method} onChangeText={setMethod} />
          <Input label={t('Treated area and details')} value={area} onChangeText={setArea} />
          <Button
            disabled={
              action.busy ||
              ![mix, license, time, quantity, unit, weather, method, area].every((x) => x.trim())
            }
            onPress={() =>
              void action.run(async () => {
                const input = {
                  jobId: job,
                  applicatorId: member,
                  mixtureId: mix,
                  licenseId: license,
                  appliedAt: time,
                  quantity,
                  unit,
                  weather,
                  method,
                  details: area,
                };
                await graph(
                  'mutation($input:ChemicalTreatmentInput!){logChemicalApplication(input:$input){id}}',
                  { input: { ...input, commandId: action.key.current(input) } },
                );
                setQuantity('');
                setArea('');
                setTime(new Date().toISOString());
              }, 'Treatment recorded')
            }
          >
            {t('Record treatment')}
          </Button>
        </>
      )}
      {action.feedback}
    </View>
  );
}
export function MyCommissions({ memberId }: { memberId: string }) {
  type Entry = {
    id: string;
    ruleName: string;
    earnedOn: string;
    currency: string;
    commissionAmountMinor: string;
    status: string;
  };
  const { data, error } = useQuery<{ listCommissionEntries: Entry[] }>(
    'query($id:ID!){listCommissionEntries(input:{memberId:$id}){id ruleName earnedOn currency commissionAmountMinor status}}',
    memberId,
  );
  return (
    <View style={s.panel}>
      <Heading small>{t('My commissions')}</Heading>
      <Notice text={error} error />
      {data?.listCommissionEntries.map((c) => (
        <View key={c.id}>
          <Text style={s.strong}>{money(c.commissionAmountMinor, c.currency) + ' / ' + c.ruleName}</Text>
          <Text>{c.earnedOn + ' / ' + t(c.status === 'pending' ? 'Earned' : c.status)}</Text>
        </View>
      ))}
      {data?.listCommissionEntries.length === 0 && <Text>{t('No commissions yet')}</Text>}
    </View>
  );
}
