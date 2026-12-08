"use client";
import { useEffect, useRef, useState } from "react";
import { cash, contactLink, hubApi, errorText } from "./model";

type Pending = { needsSession?:boolean; state?:string; attemptId: string; checkoutUrl: string | null };
type Method = { id: string; type: string; brand: string; lastFour: string };
type Saved = { id: string; state: string; actionUrl: string | null };
type SavedResult = {
  attemptId: string;
  status: string;
  actionUrl: string | null;
};
type Options = {
  revision:number; requiresManualPayment?:boolean;
  financingPreview?: import('../../../packages/contracts/src/quote-proposal').FinancingPreview;
  currency: string;
  outstandingMinor: string;
  availableMinor: string;
  allowPartial: boolean;
  allowCard: boolean;
  allowAch: boolean;
  state: string;
  pending: Pending | null;
};
function places(currency: string) {
  return (
    new Intl.NumberFormat("en", {
      style: "currency",
      currency,
    }).resolvedOptions().maximumFractionDigits ?? 2
  );
}
function units(minor: string, digits: number) {
  const v = minor.padStart(digits + 1, "0");
  return digits ? v.slice(0, -digits) + "." + v.slice(-digits) : v;
}
function minor(input: string, digits: number) {
  if (
    !new RegExp(
      "^[0-9]{1,14}" + (digits ? "(?:\\.[0-9]{1," + digits + "})?" : "") + "$",
    ).test(input)
  )
    throw new Error("Enter a valid payment amount.");
  const [whole, dec = ""] = input.split(".");
  return (
    BigInt(whole) * 10n ** BigInt(digits) +
    BigInt(dec.padEnd(digits, "0") || "0")
  ).toString();
}
export function InvoicePayment({
  invoice, expectedRevision,
  paid,
  business,
  contact,
}: {
  invoice: string; expectedRevision?:number;
  paid: () => Promise<void>;
  business: string;
  contact: string | null;
}) {
  const [options, setOptions] = useState<Options | null>(null),
    [amount, setAmount] = useState(""),
    [tip, setTip] = useState(""),
    [channel, setChannel] = useState<"card" | "ach">("card"),
    [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false),
    [note, setNote] = useState(""),
    [outcome, setOutcome] = useState<"declined" | "paid" | null>(null),
    [failedMethod, setFailedMethod] = useState(""),
    [error, setError] = useState("");
  const [methods, setMethods] = useState<Method[]>([]),
    [selected, choose] = useState(""),
    [saved, setSaved] = useState<Saved | null>(null),
    [consent, confirmConsent] = useState(false);
  const declinePanel = useRef<HTMLElement>(null);
  const methodList = useRef<HTMLDivElement>(null);
  const returningFromDecline = useRef(false);
  useEffect(() => {
    if (outcome === "declined") declinePanel.current?.focus();
    else if (returningFromDecline.current) {
      methodList.current
        ?.querySelector<HTMLInputElement>("input:checked")
        ?.focus();
      returningFromDecline.current = false;
    }
  }, [outcome]);
  const key = useRef({ body: "", id: "" }),
    lock = useRef(false);
  const call = <T,>(name: string, body?: unknown) =>
    hubApi<T>(name + "?id=" + invoice + (name==="invoiceOptions" && expectedRevision ? "&expectedRevision="+expectedRevision : ""), body);
  function display(o: Options) {
    setOptions(o);
    if (!o.allowCard && o.allowAch) setChannel("ach");
    setAmount(units(o.availableMinor, places(o.currency)));
    setPending(o.pending);
  }
  function declined() {
    const method = methods.find((m) => m.id === selected);
    setFailedMethod(
      method
        ? method.brand + " ending in " + method.lastFour
        : channel === "ach"
          ? "bank account"
          : "card",
    );
    setOutcome("declined");
    setNote("");
  }
  async function reconcile(id: string, choice?: string) {
    const result = await call<{ status: string }>(
      choice ? "invoiceSimulate" : "invoiceRefresh",
      {
        attemptId: id,
        ...(choice ? { choice } : {}),
      },
    );
    if (result.status === "succeeded") {
      setPending(null);
      setOutcome("paid");
      setNote("Payment received.");
      await paid();
    } else if (result.status === "declined" || result.status === "expired") {
      key.current = { body: "", id: "" };
      setPending(null);
      if (result.status === "declined") declined();
      else setNote("Checkout ended.");
    } else {
      setNote(
        result.status === "open"
          ? "Checkout is ready."
          : "Your payment is processing.",
      );
    }
    display(await call<Options>("invoiceOptions"));
  }
  async function showSaved(result: SavedResult) {
    if (["succeeded", "declined"].includes(result.status)) {
      setSaved(null);
      key.current = { body: "", id: "" };
      confirmConsent(false);
      if (result.status === "succeeded") {
        setOutcome("paid");
        setNote("Payment received.");
        await paid();
      } else declined();
    } else {
      setSaved({
        id: result.attemptId,
        state: result.status,
        actionUrl: result.actionUrl,
      });
      setNote(
        result.status === "requires_action"
          ? "Your bank requires confirmation."
          : "Your payment is processing.",
      );
    }
    display(await call<Options>("invoiceOptions"));
  }
  useEffect(() => {
    setOptions(null);
    setSaved(null);
    setOutcome(null);
    setNote("");
    setError("");
    choose("");
    confirmConsent(false);
    setMethods([]);
    let live = true;
    call<{ methods: Method[]; pending: Saved | null }>("savedMethods")
      .then(async (result) => {
        if (!live) return;
        setMethods(result.methods);
        setSaved(result.pending);
        const url = new URL(location.href),
          attempt = url.searchParams.get("savedPayment");
        if (attempt && url.searchParams.get("document") === invoice) {
          await showSaved(
            await call<SavedResult>("savedStatus", { attemptId: attempt }),
          );
          url.searchParams.delete("savedPayment");
          history.replaceState(null, "", url);
        }
      })
      .catch((e) => {
        if (live) setError(errorText(e));
      });
    call<Options>("invoiceOptions")
      .then(async (o) => {
        if (!live) return;
        display(o);
        const url = new URL(location.href),
          attempt = url.searchParams.get("payment");
        if (attempt && url.searchParams.get("document") === invoice) {
          url.searchParams.delete("payment");
          history.replaceState(null, "", url);
          await reconcile(attempt);
        }
      })
      .catch((e) => {
        if (live) setError(errorText(e));
      });
    return () => {
      live = false;
    };
  }, [invoice, expectedRevision]);
  async function run(fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function start() {
    if (!options) return;
    setOutcome(null);
    setNote("");
    const digits = places(options.currency),
      amountMinor = minor(amount, digits),
      tipMinor = minor(tip || "0", digits);
    if (
      BigInt(amountMinor) <= 0n ||
      BigInt(amountMinor) > BigInt(options.availableMinor)
    )
      throw new Error("Enter an amount up to the available balance.");
    const body = JSON.stringify({
      expectedRevision, invoice,
      amountMinor,
      tipMinor,
      channel,
      selected,
    });
    if (expectedRevision !== undefined && expectedRevision!==options.revision) throw Error('Reopen the updated invoice before paying.');
    if (key.current.body !== body)
      key.current = { body, id: crypto.randomUUID() };
    if (selected) {
      await showSaved(
        await call<SavedResult>("savedPayment", {
          expectedRevision:expectedRevision ?? options.revision, methodId: selected,
          commandId: key.current.id,
          amountMinor,
          tipMinor,
          consent,
        }),
      );
      return;
    }
    const result = await call<Pending & { status: string }>("invoiceCheckout", {
      commandId: key.current.id,
      expectedRevision:options.revision,
      channel: options?.allowCard ? channel : "ach",
      amountMinor,
      tipMinor,
    });
    if (result.status === "succeeded" || result.status === "declined") {
      await reconcile(result.attemptId);
      return;
    }
    setPending(result);
    if (result.checkoutUrl) location.assign(result.checkoutUrl);
  }
  async function release(attemptId:string) {
    const {status}=await call<{status:string}>('invoiceRelease',{attemptId});
    if (['succeeded','declined','expired'].includes(status)) {
      setSaved(null); setPending(null); key.current={body:'',id:''}; confirmConsent(false);
      setNote(status==='succeeded'?'Payment received.':'Payment attempt closed.');
      if (status==='succeeded') await paid();
    } else setNote('The processor has not confirmed cancellation. Check payment status again.');
    display(await call<Options>('invoiceOptions'));
  }
  let consentTotal = '';
  if (options) {
    const digits=places(options.currency);
    try { consentTotal=cash((BigInt(minor(amount,digits))+BigInt(minor(tip || '0',digits))).toString(),options.currency); } catch {}
  }
  const contactHref = contactLink(contact);
  function useNewMethod(method: "card" | "ach") {
    returningFromDecline.current = outcome === "declined";
    choose("");
    setChannel(method);
    confirmConsent(false);
    setOutcome(null);
    setNote("");
  }
  function paymentOption(
    id: string,
    label: string,
    description: string,
    checked: boolean,
    onChoose: () => void,
  ) {
    return (
      <label key={id} className="method-row">
        <input
          name={"invoice-method-" + invoice}
          type="radio"
          checked={checked}
          onChange={onChoose}
          aria-label={label}
        />
        <span>
          <strong>{label}</strong>
          <small>{description}</small>
        </span>
      </label>
    );
  }
  return (
    <div className="invoice-pay">
      {options?.requiresManualPayment && <p role="status">This invoice exceeds your automatic payment authorization. Review the total and pay manually.</p>}
      {options?.financingPreview?.eligible && <section><h3>Estimated financing payments</h3>{options.financingPreview.plans.map(p=><p key={p.months}>{cash(p.monthlyMinor,options.currency)}/month for {p.months} months at {p.aprBps/100}% APR</p>)}</section>}
      {error && (
        <p className="feedback" role="alert">
          {error}
        </p>
      )}
      {outcome === "declined" && (
        <section
          ref={declinePanel}
          tabIndex={-1}
          className="decline-panel"
          role="alert"
        >
          <h3>
            <img src="/hub/declined.svg" alt="" />
            Your payment didn’t go through
          </h3>
          <p>
            Your payment provider declined the {failedMethod}. Try another way
            to pay.
          </p>
          <div className="decline-confirm">
            <img src="/hub/verified.svg" alt="" />
            You haven’t been charged for this attempt.
          </div>
        </section>
      )}
      {outcome === "declined" && options && (
        <div className="recovery">
          <h3>Try another way</h3>
          {options.allowAch && (
            <button
              aria-label="Pay from your bank account"
              onClick={() => useNewMethod("ach")}
            >
              <span className="option-icon">
                <img src="/hub/bank.svg" alt="" />
              </span>
              <span>
                Pay from your bank account
                <small>Continue to secure bank payment</small>
              </span>
              <img src="/hub/next.svg" alt="" />
            </button>
          )}
          {options.allowCard && (
            <button
              aria-label="Use a different card"
              onClick={() => useNewMethod("card")}
            >
              <span className="option-icon">
                <img src="/hub/card.svg" alt="" />
              </span>
              <span>
                Use a different card
                <small>Enter the card details at checkout</small>
              </span>
              <img src="/hub/next.svg" alt="" />
            </button>
          )}
          {!!methods.length && (
            <button
              onClick={() => {
                returningFromDecline.current = true;
                choose(methods[0].id);
                confirmConsent(false);
                setOutcome(null);
              }}
            >
              Choose a saved payment method
            </button>
          )}
          {contactHref && (
            <a href={contactHref}>
              <span className="option-icon">
                {contactHref.startsWith("tel:") && (
                  <img src="/hub/phone.svg" alt="" />
                )}
              </span>
              <span>
                Contact {business}
                <small>{contact}</small>
              </span>
              <img src="/hub/next.svg" alt="" />
            </a>
          )}
        </div>
      )}
      {note && (
        <p
          className={"feedback" + (outcome === "paid" ? " success" : "")}
          role="status"
        >
          {note}
        </p>
      )}
      {options && (
        <p className="payment-balance">
          Outstanding balance{" "}
          <strong>
            {cash(options.outstandingMinor,options.currency)}
          </strong>
        </p>
      )}
      {saved ? (
        <fieldset disabled={busy} className="module">
          <legend>Saved payment</legend>
          {saved.state!=='processing' && <button type="button" onClick={()=>run(()=>release(saved.id))}>Cancel payment attempt</button>}
          {saved.actionUrl && (
            <a href={saved.actionUrl}>Confirm with your bank</a>
          )}
          <button
            className="secondary"
            onClick={() =>
              void run(async () =>
                showSaved(
                  await call<SavedResult>("savedStatus", {
                    attemptId: saved.id,
                  }),
                ),
              )
            }
          >
            Check saved payment status
          </button>
        </fieldset>
      ) : pending ? (
        <fieldset disabled={busy} className="module">
          <legend>
            {pending.checkoutUrl || pending.needsSession
              ? "Secure checkout"
              : "Local payment simulator"}
          </legend>
          {!pending.needsSession && !pending.checkoutUrl && <p className="state">TEST MODE · Simulated payment</p>}
          {pending.state!=='processing' && <button type="button" onClick={()=>run(()=>release(pending.attemptId))}>Cancel payment attempt</button>}
          {pending.needsSession ? <button type="button" onClick={()=>run(async()=>{
            const result=await call<Pending>('invoiceResume',{attemptId:pending.attemptId});
            setPending(result); if (result.checkoutUrl) location.assign(result.checkoutUrl);
          })}>Resume secure checkout</button> : pending.checkoutUrl ? (
            <a href={pending.checkoutUrl}>Resume secure checkout</a>
          ) : (
            (["approve", "decline", "delay", "cancel"] as const).map(
              (action) => (
                <button
                  className="secondary"
                  type="button"
                  key={action}
                  onClick={() =>
                    run(() => reconcile(pending.attemptId, action))
                  }
                >
                  {
                    {
                      approve: "Approve payment",
                      decline: "Decline payment",
                      delay: "Delay settlement",
                      cancel: "Cancel checkout",
                    }[action]
                  }
                </button>
              ),
            )
          )}
          <button
            type="button"
            className="secondary"
            onClick={() => run(() => reconcile(pending.attemptId))}
          >
            Check payment status
          </button>
        </fieldset>
      ) : (
        outcome !== "declined" &&
        options &&
        (options.allowCard || options.allowAch) &&
        BigInt(options.availableMinor) > 0n && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(start);
            }}
          >
            <fieldset disabled={busy}>
              <legend>Pay this invoice</legend>
              <div
                ref={methodList}
                className="method-list"
                role="radiogroup"
                aria-label="Pay with"
              >
                {methods.map((m) =>
                  paymentOption(
                    m.id,
                    m.brand + " ending in " + m.lastFour,
                    m.type === "card" ? "Saved card" : "Verified bank account",
                    selected === m.id,
                    () => {
                      choose(m.id);
                      confirmConsent(false);
                      setOutcome(null);
                    },
                  ),
                )}
                {options.allowAch &&
                  paymentOption(
                    "bank",
                    "Bank account",
                    "Continue to secure bank payment",
                    !selected && channel === "ach",
                    () => useNewMethod("ach"),
                  )}
                {options.allowCard &&
                  paymentOption(
                    "card",
                    methods.some((m) => m.type === "card")
                      ? "A different card"
                      : "Card or digital wallet",
                    "Enter your details at checkout",
                    !selected && channel === "card",
                    () => useNewMethod("card"),
                  )}
              </div>
              <div className="payment-amounts">
                <label>
                  Payment amount ({options.currency})
                  <input
                    inputMode="decimal"
                    value={amount}
                    readOnly={!options.allowPartial}
                    onChange={(e) => {setAmount(e.target.value);confirmConsent(false);}}
                  />
                </label>
                <label>
                  Tip ({options.currency}, optional)
                  <input
                    inputMode="decimal"
                    value={tip}
                    onChange={(e) => {setTip(e.target.value);confirmConsent(false);}}
                    placeholder="0"
                  />
                </label>
              </div>
              <div role="group" aria-label="Tip presets">{[15,18,20].map(percent=><button type="button" key={percent} onClick={()=>{
                try {
                  const digits=places(options.currency);
                  setTip(units(((BigInt(minor(amount,digits))*BigInt(percent)+50n)/100n).toString(),digits));
                  confirmConsent(false);
                } catch {setError('Enter a payment amount before choosing a tip.');}
              }}>{percent}%</button>)}</div>
              {consentTotal && <p>Total charged today <strong>{consentTotal}</strong></p>}
              {selected && (
                <label className="choice">
                  <input
                    type="checkbox"
                    checked={consent}
                    onChange={(e) => confirmConsent(e.target.checked)}
                    required
                  />
                  I authorize a total payment of {consentTotal || "the amount shown"}, including tip, using my selected saved method.
                </label>
              )}
              {options.allowAch && (
                <a
                  href={
                    "/?tab=Wallet&returnInvoice=" + encodeURIComponent(invoice)
                  }
                >
                  Manage saved cards and bank accounts
                </a>
              )}
              <div className="payment-submit">
                <button
                  className="primary wide"
                  type="submit"
                  disabled={Boolean(selected) && !consent}
                >
                  {selected
                    ? "Pay with saved method"
                    : !options.allowCard || channel === "ach"
                      ? "Continue to bank payment"
                      : "Continue to card payment"}
                </button>
                <small>
                  <img src="/hub/secure.svg" alt="" />
                  Secure payment
                </small>
              </div>
            </fieldset>
          </form>
        )
      )}
    </div>
  );
}
