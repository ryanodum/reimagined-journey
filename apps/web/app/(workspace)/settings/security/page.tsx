'use client';
import { useState, useEffect } from 'react';
import { graph, message, staffPost } from '../../../../lib/staff';
import {AuthenticatorSettings} from '../../../../components/AuthenticatorSettings';
import { Alert } from '../../../../components/ui';
import '../../../../components/accounting-books.css';
type Status = {
  totpEnabled:boolean;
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
    [backup,setBackup]=useState(''),[rotated,setRotated]=useState(false),
    [digits, code] = useState(''),
    [error, notice] = useState(''),
    [busy, lock] = useState(false);

  const refresh = async () =>
    setView((await graph<{ securityStatus: Status }>('{securityStatus}')).securityStatus);
  useEffect(() => {
    refresh().catch((e) => notice(message(e)));
  }, []);
  async function run(fn: () => Promise<void | boolean>) {
    lock(true);
    notice('');
    try {
      const keep=await fn();
      if(keep!==false && !rotated)await refresh();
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
      {backup && <section aria-label="Phone recovery code"><h2>Save your recovery code</h2><p>Store this single-use code separately from your phone. You need it and your password to restore verification if the phone is lost.</p><code>{backup}</code>{rotated && <p><a href="/login">Sign in again with your replacement phone</a></p>}</section>}
      <p>
        <a href="/account/recover">Recover or reset your password</a>
      </p>
      <AuthenticatorSettings/>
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
                  {!rotated && !handle && <form onSubmit={e=>{e.preventDefault();const key=(e.nativeEvent as SubmitEvent).submitter?.getAttribute('value');
                    void run(async()=>{const r=await staffPost<{handle:string;purpose:string}>('changePhone',{phone,password,backup:key==='backup'});issue(r.handle);mode(r.purpose);code('');setPass('');});}}>
                    <label>Current password<input required type="password" autoComplete="current-password" value={password} onChange={e=>setPass(e.target.value)}/></label>
                    <label>Replacement phone with country code<input type="tel" value={phone} onChange={e=>update(e.target.value)}/></label>
                    <button value="replace" disabled={busy||!phone}>Verify current phone to replace it</button>
                    <button value="backup" disabled={busy}>Verify current phone for a recovery code</button>
                  </form>}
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
                      const response=await graph<{verifyOwnerChallenge:{handle?:string;purpose?:string;recoveryCode?:string}}>('mutation($i:OwnerVerificationInput!){verifyOwnerChallenge(input:$i)}', {
                        i:{handle,code:digits,...(purpose==='payout'?{schedule:value}:{}),...(['phone_old','phone_new','backup'].includes(purpose)?{purpose}:{})}
                      });
                      const next=response.verifyOwnerChallenge;
                      issue(next.handle??''); if(next.purpose)mode(next.purpose);
                      if(next.recoveryCode)setBackup(next.recoveryCode);
                      if(purpose==='phone_new'){setRotated(true);setView(null);}
                      code('');
                      if(purpose==='phone_new')return false;
                    });
                  }}
                >
                  <label>
                    {purpose==='phone_old'?'Code from current phone':purpose==='phone_new'?'Code from replacement phone':'Verification code'}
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
