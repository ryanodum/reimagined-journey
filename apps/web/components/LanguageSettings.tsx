'use client';
import {useState,type FormEvent} from 'react';
import {useRouter} from 'next/navigation';
import {graph,message} from '../lib/staff';
import {Alert, Feedback} from './ui';
import {useWebLocale,type WebLocale} from './WebLocale';
export function LanguageSettings(){
  const {locale,apply,t}=useWebLocale(), router=useRouter();
  const [selected,select]=useState<WebLocale>(locale),[busy,setBusy]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState(false);
  async function submit(e:FormEvent){
    e.preventDefault();setBusy(true);setSaved(false);setError('');
    try{
      const response=await graph<{setWebLanguage:WebLocale}>('mutation($language:WebLanguage!,$expected:WebLanguage!){setWebLanguage(language:$language,expected:$expected)}',{language:selected,expected:locale});
      apply(response.setWebLanguage);select(response.setWebLanguage);setSaved(true);router.refresh();
    }catch(err){setError(message(err));}finally{setBusy(false);}
  }
  return <><header className="pagehead"><h1>{t('Workspace language')}</h1></header>
    <form className="panel form" onSubmit={submit}><label>{t('Language for your account')}
      <select value={selected} onChange={e=>{select(e.target.value as WebLocale);setSaved(false);}}>
        <option value="en" lang="en">English</option><option value="es" lang="es">Español</option></select></label>
      <div className="actions"><button className="primary" disabled={busy}>{t('Save language')}</button></div>
    </form><Feedback>{saved&&t('Language saved.')}</Feedback><Alert>{t(error)}</Alert></>;
}
