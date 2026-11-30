'use client';
import { useState, useEffect } from 'react';
import { graph, message, staffPost } from '../../../../lib/staff';
import { Alert } from '../../../../components/ui';
import '../../../../components/accounting-books.css';
type Status = {
  phone: string | null;
  owner: boolean;
  paymentsActive: boolean;
  payoutSchedule: string | null;
  transport: string;
};
export default function Security() {
  const [view, setView] = useState<Status | null>(null),
    [phone, update] = useState(''),
    [password, setPass] = useState(''),
    [value, setValue] = useState('daily'),
    [handle, issue] = useState(''),
    [purpose, mode] = useState('enroll'),
    [digits, code] = useState(''),
    [error, notice] = useState(''),
    [busy, lock] = useState(false);
  const refresh = async () =>
    setView((await graph<{ securityStatus: Status }>('{securityStatus}')).securityStatus);
  useEffect(() => {
    refresh().catch((e) => notice(message(e)));
  }, []);
  async function run(fn: () => Promise<void>) {
    lock(true);
    notice('');
    try {
      await fn();
      await refresh();
    } catch (e) {
      notice(message(e));
    } finally {
      lock(false);
    }
  }
  return (
    <section className="ab">
      <h1>Account security</h1>
      <Alert>{error}</Alert>
      <p>
        <a href="/account/recover">Recover or reset your password</a>
      </p>
      {view && (
        <div className="ab-card">
          <p>Transport · {view.transport}</p>
          {view.owner && view.paymentsActive && (
            <>
              <h2>Payments verification</h2>
              {!view.phone ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void run(async () => {
                      const r = await staffPost<{ handle: string }>('enrollSms', { phone, password });
                      issue(r.handle);
                      mode('enroll');
                      setPass('');
                    });
                  }}
                >
                  <label>
                    Owner phone
                    <input required type="tel" value={phone} onChange={(e) => update(e.target.value)} />
                  </label>
                  <label>
                    Current password
                    <input
                      required
                      type="password"
                      value={password}
                      onChange={(e) => setPass(e.target.value)}
                    />
                  </label>
                  <button disabled={busy}>Send enrollment code</button>
                </form>
              ) : (
                <>
                  <p>Verified phone {view.phone}</p>
                  <p>Payout schedule · {view.payoutSchedule ?? 'Processor default'}</p>
                  <label>
                    New payout schedule
                    <select
                      aria-label="New payout schedule"
                      value={value}
                      onChange={(e) => setValue(e.target.value)}
                    >
                      {['daily', 'weekly', 'monthly'].map((v) => (
                        <option key={v}>{v}</option>
                      ))}
                    </select>
                  </label>
                  <button
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        const r = await graph<{ issuePayoutVerification: { handle: string } }>(
                          'mutation($s:String!){issuePayoutVerification(schedule:$s)}',
                          { s: value },
                        );
                        mode('payout');
                        issue(r.issuePayoutVerification.handle);
                      })
                    }
                  >
                    Verify schedule change
                  </button>
                </>
              )}
              {handle && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void run(async () => {
                      await graph('mutation($i:OwnerVerificationInput!){verifyOwnerChallenge(input:$i)}', {
                        i: { handle, code: digits, ...(purpose === 'payout' ? { schedule: value } : {}) },
                      });
                      issue('');
                      code('');
                    });
                  }}
                >
                  <label>
                    Verification code
                    <input
                      required
                      inputMode="numeric"
                      pattern="[0-9]{6}"
                      value={digits}
                      onChange={(e) => code(e.target.value)}
                    />
                  </label>
                  <button disabled={busy}>Confirm verification</button>
                </form>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
