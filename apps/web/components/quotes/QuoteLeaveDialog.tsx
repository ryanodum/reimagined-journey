'use client';
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

type NavigationEvents = EventTarget & {traverseTo(key:string):unknown};
type Traversal = Event & {navigationType?:string;destination?:{url?:string;key?:string};hashChange?:boolean};
type Destination = { url: string; historyKey?:string; opener: HTMLElement | null };

export default function QuoteLeaveDialog({dirty,busy,reconciling,save,quoteId}:{
  dirty:boolean;busy:boolean;reconciling:boolean;save:()=>Promise<number|null>;quoteId:string;
}) {
  const router=useRouter(), dialog=useRef<HTMLDialogElement>(null);
  const [destination,setDestination]=useState<Destination|null>(null);
  const proceeding=useRef(false);
  useEffect(()=>{
    if (!dirty) {proceeding.current=false;return;}
    const navigation=(window as Window & {navigation?:NavigationEvents}).navigation;
    const warn=(event:BeforeUnloadEvent)=>{if(!proceeding.current){event.preventDefault();event.returnValue='';}};
    const click=(event:MouseEvent)=>{
      if(proceeding.current || event.defaultPrevented || event.button!==0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)return;
      const link=event.target instanceof Element?event.target.closest('a[href]'):null;
      if(!(link instanceof HTMLAnchorElement) || (link.target && link.target!=='_self') || link.hasAttribute('download') ||
         link.origin!==location.origin || (link.pathname===location.pathname && link.search===location.search))return;
      event.preventDefault();event.stopPropagation();
      setDestination({url:link.href,opener:link});
    };
    const traverse=(event:Event)=>{
      const e=event as Traversal;
      if(proceeding.current || e.navigationType!=='traverse' || e.hashChange || !e.cancelable || !e.destination?.url || !e.destination.key)return;
      const url=new URL(e.destination.url);
      if(url.origin!==location.origin || (url.pathname===location.pathname && url.search===location.search))return;
      e.preventDefault();setDestination({url:url.href,historyKey:e.destination.key,opener:document.activeElement instanceof HTMLElement?document.activeElement:null});
    };
    window.addEventListener('beforeunload',warn);document.addEventListener('click',click,true);navigation?.addEventListener('navigate',traverse);
    return ()=>{window.removeEventListener('beforeunload',warn);document.removeEventListener('click',click,true);navigation?.removeEventListener('navigate',traverse);};
  },[dirty]);
  useEffect(()=>{if(destination && !dialog.current?.open) dialog.current?.showModal();},[destination]);

  function keepEditing(){
    dialog.current?.close();destination?.opener?.focus();setDestination(null);
  }
  function leave(next:Destination,revision?:number){
    const url=new URL(next.url);
    if(revision!==undefined && url.pathname==='/settings/taxes' && url.searchParams.get('id')===quoteId)url.searchParams.set('version',String(revision));
    proceeding.current=true;dialog.current?.close();setDestination(null);
    const navigation=(window as Window & {navigation?:NavigationEvents}).navigation;
    if(next.historyKey && navigation)navigation.traverseTo(next.historyKey);
    else router.push(url.pathname+url.search+url.hash);
  }
  return <dialog ref={dialog} className="quote-leave-dialog" aria-labelledby="leave-quote-heading" onCancel={e=>{e.preventDefault();if(!busy)keepEditing();}}>
    <h2 id="leave-quote-heading">Leave this quote?</h2>
    <p>Your changes haven’t been saved.</p>
    <div className="quote-tools">
      <button type="button" className="secondary" autoFocus disabled={busy} onClick={keepEditing}>Continue editing</button>
      <button type="button" className="secondary" disabled={busy} onClick={()=>destination&&leave(destination)}>Discard and leave</button>
      <button type="button" className="primary" disabled={busy || reconciling} onClick={async()=>{
        if(!destination)return;const next=destination, revision=await save();
        if(revision!==null)leave(next,revision);else keepEditing();
      }}>Save and leave</button>
    </div>
  </dialog>;
}
