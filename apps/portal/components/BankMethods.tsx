'use client';
import { useEffect, useRef, useState } from 'react';
import Script from 'next/script';
import { errorText, hubApi } from './model';
type Entry = 'manual' | 'plaid' | 'check_scan';
type Setup = {
  id: string;
  entry: Entry;
  state: string;
  lastFour: string | null;
  methodId: string | null;
  mode?: string;
  linkToken?: string;
};
type Overview = { available: boolean; canScan: boolean; mode: string; setups: Setup[] };
type LinkHandle = { open: () => void; destroy: () => void };
type LinkSDK = {
  create: (options: {
    token: string;
    receivedRedirectUri?: string;
    onSuccess: (token: string, meta: { accounts: { id: string }[] }) => void;
    onExit: () => void;
  }) => LinkHandle;
};
export default function BankMethods() {
  const [returnInvoice, setReturnInvoice] = useState(''),
    [desk, setDesk] = useState<Overview | null>(null),
    [setup, setSetup] = useState<Setup | null>(null),
    [busy, lock] = useState(false),
    [error, setError] = useState(''),
    [note, setNote] = useState('');
  const [holder, setHolder] = useState(''),
    [business, setBusiness] = useState(false),
    [kind, setKind] = useState('checking'),
    [routing, setRouting] = useState(''),
    [account, setAccount] = useState(''),
    [agree, setAgree] = useState(false);
  const [first, a1] = useState(''),
    [second, a2] = useState(''),
    [code, setCode] = useState(''),
    [linked, setLinked] = useState<{ publicToken: string; accountId: string } | null>(null),
    [plaidReady, ready] = useState(false);
  const widget = useRef<LinkHandle | null>(null),
    clicked = useRef(false),
    resume = useRef<string | null>(null),
    command = useRef<{ id: string; entry: Entry } | null>(null);
  async function reload() {
    setDesk(await hubApi<Overview>('bankMethods'));
  }
  useEffect(() => {
    let live = true;
    void (async () => {
      const returnId = new URL(location.href).searchParams.get('returnInvoice');
      if (returnId && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(returnId))
        setReturnInvoice(returnId);
      const result = await hubApi<Overview>('bankMethods');
      if (!live) return;
      setDesk(result);
      if (result.mode !== 'production' || !new URL(location.href).searchParams.has('oauth_state_id')) return;
      const previous = JSON.parse(sessionStorage.getItem('fsm_bank_link_return') ?? 'null');
      if (!previous || typeof previous.id !== 'string' || previous.expires <= Date.now())
        throw new Error('Start a new bank login.');
      const r = await hubApi<Setup>('startBank', { entry: 'plaid', commandId: previous.id });
      if (live && r.state === 'input') {
        command.current = { id: r.id, entry: 'plaid' };
        resume.current = location.href;
        setSetup(r);
      }
    })().catch((e) => {
      if (live) setError(errorText(e));
    });
    return () => {
      live = false;
      widget.current?.destroy();
    };
  }, []);
  async function run(f: () => Promise<void>) {
    if (clicked.current) return;
    clicked.current = true;
    lock(true);
    setError('');
    setNote('');
    try {
      await f();
    } catch (e) {
      setError(errorText(e));
    } finally {
      clicked.current = false;
      lock(false);
    }
  }
  function clear() {
    sessionStorage.removeItem('fsm_bank_link_return');
    resume.current = null;
    setSetup(null);
    setHolder('');
    setRouting('');
    setAccount('');
    setLinked(null);
    setAgree(false);
    setCode('');
    a1('');
    a2('');
    widget.current?.destroy();
    widget.current = null;
    command.current = null;
  }
  async function start(entry: Entry) {
    if (command.current?.entry !== entry) command.current = { id: crypto.randomUUID(), entry };
    const row = await hubApi<Setup>('startBank', { entry, commandId: command.current.id });
    setSetup(row);
  }
  function openLink() {
    if (!setup?.linkToken) return;
    const sdk = (window as Window & { Plaid?: LinkSDK }).Plaid;
    if (!sdk) {
      setError('Bank login is unavailable.');
      return;
    }
    const redirect = resume.current;
    resume.current = null;
    sessionStorage.setItem(
      'fsm_bank_link_return',
      JSON.stringify({ id: setup.id, expires: Date.now() + 3 * 3600000 })
    );
    function finishLink() {
      const url = new URL(location.href);
      url.searchParams.delete('oauth_state_id');
      history.replaceState(null, '', url);
      sessionStorage.removeItem('fsm_bank_link_return');
    }
    widget.current?.destroy();
    widget.current = sdk.create({
      token: setup.linkToken,
      ...(redirect ? { receivedRedirectUri: redirect } : {}),
      onSuccess: (publicToken, meta) => {
        finishLink();
        const accountId = meta.accounts[0]?.id;
        if (accountId) setLinked({ publicToken, accountId });
        else setError('Choose a checking or savings account.');
      },
      onExit: finishLink
    });
    widget.current.open();
  }
  useEffect(() => {
    if (plaidReady && setup?.linkToken && resume.current) openLink();
  }, [plaidReady, setup?.linkToken]);
  async function authorize() {
    if (!setup) return;
    const r = await hubApi<Setup>('bankAuthorize?id=' + setup.id, {
      consent: agree,
      holder,
      holderType: business ? 'company' : 'individual',
      ...(setup.entry === 'plaid' ? linked : { details: { routing, account, kind } })
    });
    clear();
    setNote(
      r.state === 'verified' ? 'Bank account verified.' : 'Check your bank statement to finish verification.'
    );
    await reload();
  }
  async function photo(file: File) {
    if (!setup) return;
    if (file.size > 5_000_000) throw new Error('Choose a PNG or JPEG no larger than 5 MB.');
    const encoded = await new Promise<string>((ok, no) => {
      const reader = new FileReader();
      reader.onerror = () => no(new Error('The photo could not be read.'));
      reader.onload = () => ok(String(reader.result).split(',')[1]);
      reader.readAsDataURL(file);
    });
    const d = await hubApi<{ routing: string; account: string }>('bankScan?id=' + setup.id, {
      photo: encoded
    });
    setAccount(d.account);
    setRouting(d.routing);
    setAgree(false);
    setNote('Check the routing and account numbers below before you authorize a debit.');
  }
  if (!desk) return error ? <p role="alert">{error}</p> : null;
  if (!desk.available && !desk.setups.length) return null;
  return (
    <section className="module wallet-panel">
      <h2>Bank accounts</h2>
      {returnInvoice && (
        <p>
          <a href={'/?kind=invoice&document=' + encodeURIComponent(returnInvoice)}>Return to invoice</a>
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {note && <p role="status">{note}</p>}
      {desk.setups.map((r) => (
        <div key={r.id}>
          <p>
            US bank account ending in {r.lastFour} ·{' '}
            {r.state === 'verified' ? 'Verified' : 'Verification needed'}
          </p>
          {r.state === 'pending' && (
            <button
              disabled={busy}
              onClick={() => {
                clear();
                setSetup(r);
              }}
            >
              Verify account ending in {r.lastFour}
            </button>
          )}
          {r.state === 'verified' && (
            <button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await hubApi('bankRevoke?id=' + r.id, {});
                  setNote('Bank authorization revoked.');
                  await reload();
                })
              }
            >
              Revoke account ending in {r.lastFour}
            </button>
          )}
        </div>
      ))}
      {desk.mode==='simulator' && setup && <p className="state">TEST MODE · Simulated bank setup</p>}
      {!setup ? (
        desk.available && (
          <div className="actions">
            <button disabled={busy} onClick={() => void run(() => start('plaid'))}>
              Connect with bank login
            </button>
            <button disabled={busy} onClick={() => void run(() => start('manual'))}>
              Enter bank details
            </button>
            {desk.canScan && (
              <button disabled={busy} onClick={() => void run(() => start('check_scan'))}>
                Scan a check
              </button>
            )}
          </div>
        )
      ) : setup.state === 'pending' ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const result = await hubApi<Setup>(
                'bankVerify?id=' + setup.id,
                code
                  ? { descriptor: code.trim().toUpperCase() }
                  : { amounts: [Number(first), Number(second)] }
              );
              setNote(
                result.state === 'verified'
                  ? 'Bank account verified.'
                  : result.state === 'failed'
                    ? 'Verification failed. Start a new bank setup.'
                    : 'Those deposits did not match.'
              );
              clear();
              await reload();
            });
          }}
        >
          <h3>Verify microdeposits</h3>
          <p>Enter the two deposit amounts in cents, or the statement code beginning with SM.</p>
          {desk.mode === 'simulator' && <p>Local bank statement shows deposits of 32¢ and 45¢.</p>}
          <label>
            First deposit (cents)
            <input
              inputMode="numeric"
              type="number"
              min="1"
              max="99"
              value={first}
              required={!code}
              onChange={(e) => a1(e.target.value)}
            />
          </label>
          <label>
            Second deposit (cents)
            <input
              inputMode="numeric"
              type="number"
              min="1"
              max="99"
              value={second}
              required={!code}
              onChange={(e) => a2(e.target.value)}
            />
          </label>
          <label>
            Statement code (if supplied)
            <input maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
          </label>
          <button disabled={busy}>Verify deposits</button>
          <button type="button" onClick={clear}>
            Cancel
          </button>
        </form>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(authorize);
          }}
        >
          <h3>
            {setup.entry === 'check_scan'
              ? 'Review a check'
              : setup.entry === 'plaid'
                ? 'Bank login'
                : 'Enter bank details'}
          </h3>
          {setup.entry === 'check_scan' && (
            <label>
              Photo of the front of the check
              <input
                type="file"
                accept="image/jpeg,image/png"
                capture="environment"
                disabled={busy}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void run(() => photo(file));
                }}
              />
            </label>
          )}
          {setup.entry === 'plaid' ? (
            <>
              {desk.mode === 'production' ? (
                <>
                  <Script
                    src="https://cdn.plaid.com/link/v2/stable/link-initialize.js"
                    onReady={() => ready(true)}
                  />
                  <button type="button" disabled={!plaidReady || busy} onClick={openLink}>
                    Open secure bank login
                  </button>
                </>
              ) : (
                <>
                  <label>
                    Local bank account
                    <select value={kind} onChange={(e) => setKind(e.target.value)}>
                      <option value="checking">Checking</option>
                      <option value="savings">Savings</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        setLinked(await hubApi('bankSimulate?id=' + setup.id, { choice: kind }));
                      })
                    }
                  >
                    Approve local bank login
                  </button>
                </>
              )}
              {linked && <p>Bank login connected. Review and authorize the account below.</p>}
            </>
          ) : (
            <>
              <label>
                Routing number
                <input
                  required
                  inputMode="numeric"
                  autoComplete="off"
                  pattern="[0-9]{9}"
                  value={routing}
                  onChange={(e) => setRouting(e.target.value)}
                />
              </label>
              <label>
                Account number
                <input
                  required
                  type="password"
                  inputMode="numeric"
                  autoComplete="new-password"
                  pattern="[0-9]{4,17}"
                  value={account}
                  onChange={(e) => setAccount(e.target.value)}
                />
              </label>
              <label>
                Account type
                <select value={kind} onChange={(e) => setKind(e.target.value)}>
                  <option value="checking">Checking</option>
                  <option value="savings">Savings</option>
                </select>
              </label>
            </>
          )}
          <label>
            Name on bank account
            <input value={holder} onChange={(e) => setHolder(e.target.value)} required maxLength={150} />
          </label>
          <label>
            <input type="checkbox" checked={business} onChange={(e) => setBusiness(e.target.checked)} />
            Business bank account
          </label>
          <label>
            <input type="checkbox" required checked={agree} onChange={(e) => setAgree(e.target.checked)} />I
            authorize this business and its payment processor to save my bank account and debit it
            electronically for payments I approve. I can revoke this authorization here.
          </label>
          <button disabled={busy || !agree || (setup.entry === 'plaid' && !linked)}>
            Authorize bank account
          </button>
          <button type="button" onClick={clear}>
            Cancel
          </button>
        </form>
      )}
    </section>
  );
}
