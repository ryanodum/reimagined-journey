import { cash, calendarDay, displayState, type DocumentSummary } from "./model";

export default function InvoiceSummary({
  item,
  receipt,
}: {
  item: DocumentSummary;
  receipt: boolean;
}) {
  const settled =
    !receipt && item.status === "paid" && item.outstandingMinor === "0";
  const balance =
    receipt || settled
      ? item.totalMinor
      : (item.outstandingMinor ?? item.totalMinor);
  return (
    <>
      <div className="invoice-title">
        <h2>
          {receipt ? "Payment receipt" : "Invoice"} {item.number}
        </h2>
        {balance != null && (
          <p className="large-money">{cash(balance, item.currency)}</p>
        )}
        <span className={"document-status" + (item.pastDue ? " overdue" : "")}>
          {item.pastDue
            ? "Past due"
            : item.status === "issued"
              ? item.currentRevision === false
                ? "Invoice total"
                : "Amount due"
              : displayState(item.status)}
        </span>
        {item.dueOn && !receipt && (
          <span> · Due {calendarDay(item.dueOn)}</span>
        )}
      </div>
      {settled && (
        <section
          className="invoice-settled"
          aria-label="Payment confirmed"
          role="status"
        >
          <img src="/hub/verified.svg" alt="" />
          <div>
            <h3>Paid in full</h3>
            <p>Outstanding balance {cash("0", item.currency)}</p>
          </div>
        </section>
      )}
      {!!item.lines?.length && (
        <section
          className="invoice-summary module"
          aria-label="Invoice details"
        >
          <dl>
            {item.lines.map((l, i) => (
              <div key={i}>
                <dt>{l.description}{l.quantity!=null && <small> · Qty {Number(l.quantity)}</small>}</dt>
                <dd>{cash(l.totalMinor, item.currency)}</dd>
              </div>
            ))}
            {item.subtotalMinor!=null && <div><dt>Subtotal</dt><dd>{cash(item.subtotalMinor,item.currency)}</dd></div>}
            {item.taxMinor != null && BigInt(item.taxMinor) !== 0n && (
              <div>
                <dt>Tax</dt>
                <dd>{cash(item.taxMinor, item.currency)}</dd>
              </div>
            )}
            {item.totalMinor != null && (
              <div className="summary-total">
                <dt>Total</dt>
                <dd>{cash(item.totalMinor, item.currency)}</dd>
              </div>
            )}
            {item.paidMinor!=null && <div><dt>Payments &amp; credits</dt><dd>{cash(item.paidMinor,item.currency)}</dd></div>}
          </dl>
          {item.discountMinor != null && BigInt(item.discountMinor) > 0n && (
            <small>
              Includes a {cash(item.discountMinor, item.currency)} discount.
            </small>
          )}
        </section>
      )}
    </>
  );
}
