'use client';
import {useState} from 'react';
import {staffPost,message} from '../../../lib/staff';
export default function RecoverPhone() {
  const [handle,setHandle]=useState(''),[backup,setBackup]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
  return <main className="login"><h1>Recover your verification phone</h1>
    {backup?<section><h2>Save your new recovery code</h2><p>Store this code separately from your phone. Your previous code and remembered devices have expired.</p><code>{backup}</code><p><a href="/login">Sign in with the replacement phone</a></p></section>:
    <form onSubmit={async e=>{e.preventDefault();if(busy)return;setBusy(true);setError('');const values=Object.fromEntries(new FormData(e.currentTarget));
      try{if(handle){const r=await staffPost<{recoveryCode:string}>('confirmRecoveredPhone',{handle,code:values.code});setBackup(r.recoveryCode);}
      else{const r=await staffPost<{handle:string}>('recoverPhone',values);setHandle(r.handle);}}
      catch(e){setError(message(e));}finally{setBusy(false);}}}>
      {handle?<label>Code from replacement phone<input name="code" required inputMode="numeric" pattern="[0-9]{6}"/></label>:<>
        <p>Use the single-use recovery code saved when you verified your phone.</p>
        <label>Workspace ID<input name="tenantId" required/></label><label>Email<input name="email" type="email" required/></label>
        <label>Current password<input name="password" type="password" required autoComplete="current-password"/></label>
        <label>Saved recovery code<input name="recoveryCode" type="password" required autoComplete="off"/></label>
        <label>Replacement phone with country code<input name="phone" type="tel" required/></label></>}
      <button disabled={busy}>{handle?'Confirm replacement phone':'Verify replacement phone'}</button>{error&&<p role="alert">{error}</p>}
    </form>}
  </main>;
}
