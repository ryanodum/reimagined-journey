'use client';
import { useOffice } from './workspace/OfficeContext';
import { useWebLocale } from './WebLocale';
import { Choices, OperationForm, usePanelQuery } from './enterprise-forms';
import { val } from './workforce/model';
import { titleCase } from '../lib/staff';

type Line = {
  id: string;
  targetName: string;
  itemName: string;
  actionKind: string;
  onHandSnapshot: string;
  reorderPointSnapshot: string;
  suggestedQuantity: string;
  approvedQuantity: string;
  vendorId: string | null;
  purchaseOrderId: string | null;
};
type Run = { id: string; runNumber: string; warehouseName: string; status: string; lines: Line[] };
type Data = {
  listReplenishmentRuns: Run[];
  listInventoryLocations: { id: string; name: string; kind: string; active: boolean }[];
  listVendors: { id: string; name: string; active: boolean }[];
};
const query = `query($choices:Boolean!){listInventoryLocations @include(if:$choices){id name kind active} listVendors @include(if:$choices){id name active} listReplenishmentRuns{id runNumber warehouseName status
  lines{id targetName itemName actionKind onHandSnapshot reorderPointSnapshot suggestedQuantity approvedQuantity vendorId purchaseOrderId}}}`;
export function ReplenishmentPanel() {
  const { t } = useWebLocale();
  const tools = useOffice().card?.tools ?? [];
  const edit = tools.includes('editReplenishment');
  const choices = tools.includes('replenishmentChoices');
  const { data, error, refresh } = usePanelQuery<Data>(query, { choices });
  const vendors = data?.listVendors?.filter((v) => v.active) ?? [];
  return (
    <main className="panel">
      <h1>{t("Truck replenishment")}</h1>
      {error && <p role="alert">{error}</p>}
      {choices && <OperationForm
        name="generateReplenishmentRun"
        type="GenerateReplenishmentInput"
        label={t("Generate pick ticket")}
        after={refresh}
        input={(f) => ({
          warehouseLocationId: val(f, 'warehouse'),
          defaultVendorId: val(f, 'vendor') || null,
        })}
      >
        <Choices
          name="warehouse"
          label={t("Source warehouse")}
          options={data?.listInventoryLocations.filter((l) => l.active && l.kind === 'warehouse') ?? []}
        />
        <Choices name="vendor" label={t("Default vendor")} optional options={vendors} />
      </OperationForm>}
      {data?.listReplenishmentRuns.length === 0 && <p>{t("No replenishment runs yet.")}</p>}
      {data?.listReplenishmentRuns.map((r) => (
        <section key={r.id}>
          <h2>
            {r.warehouseName} · {t(titleCase(r.status))}
          </h2>
          <p>{r.runNumber}</p>
          <table>
            <thead>
              <tr>
                {['Item', 'Destination', 'Action', 'On hand', 'Reorder point', 'Suggested', 'Approved'].map(
                  (s) => (
                    <th key={s}>{t(s)}</th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {r.lines.map((l) => (
                <tr key={l.id}>
                  <th>{l.itemName}</th>
                  <td>{l.targetName}</td>
                  <td>{l.actionKind === 'vendor_po' ? t("Purchase order") : t("Transfer")}</td>
                  <td>{l.onHandSnapshot}</td>
                  <td>{l.reorderPointSnapshot}</td>
                  <td>{l.suggestedQuantity}</td>
                  <td>{l.approvedQuantity}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!r.lines.length && <p>{t("Stock meets the configured levels.")}</p>}
          {edit && r.status === 'draft' && (
            <OperationForm
              name="approveReplenishmentRun"
              type="ApproveReplenishmentInput"
              label={t("Approve run")}
              after={refresh}
              input={(f) => ({
                runId: r.id,
                lines: r.lines.map((l) => ({
                  lineId: l.id,
                  approvedQuantity: val(f, l.id),
                  vendorId: choices ? val(f, 'vendor-' + l.id) || null : l.vendorId,
                })),
              })}
            >
              {r.lines.map((l) => (
                <div key={l.id}>
                  <label>
                    {l.targetName} · {l.itemName} {t("quantity")}
                    <input
                      required
                      name={l.id}
                      type="number"
                      step=".0001"
                      min="0"
                      max={l.suggestedQuantity}
                      defaultValue={l.approvedQuantity}
                    />
                  </label>
                  {choices && l.actionKind === 'vendor_po' && (
                    <label>
                      {t("Vendor")}
                      <select name={'vendor-' + l.id} defaultValue={l.vendorId ?? ''}>
                        <option value="">{t("Choose vendor…")}</option>
                        {vendors.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
              ))}
            </OperationForm>
          )}
          {edit && r.status === 'approved' && (
            <OperationForm
              name="fulfillReplenishmentRun"
              type="ReplenishmentRunAction"
              input={() => ({ runId: r.id })}
              after={refresh}
              label={t("Transfer stock and draft orders")}
            />
          )}
          {edit && ['draft', 'approved'].includes(r.status) && (
            <OperationForm
              name="cancelReplenishmentRun"
              confirmRecord={r.runNumber}
              type="ReplenishmentRunAction"
              input={() => ({ runId: r.id })}
              after={refresh}
              label={t("Cancel run")}
            />
          )}
        </section>
      ))}
    </main>
  );
}
