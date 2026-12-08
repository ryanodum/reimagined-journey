'use client';
import { useEffect, useRef, useState } from 'react';
import { useWebLocale } from '../WebLocale';
import { useWorkspace } from '../WorkspaceContext';
import { amount, type Invoice, type Run } from './model';
import { useBillingRead } from './billing-pages';
import { downloadPdf } from './StatementExport';
import { useBillingMutation } from './commands';

type InvoiceLine = {description:string;quantity:string;unitPriceMinor:string;totalMinor:string};
export type Preview = {lines:InvoiceLine[]; subtotalMinor:string; discountMinor:string; taxMinor:string; depositMinor:string; outstandingMinor:string; totalMinor:string};
type Recipient = {id:string;name:string;channel:string;address:string};
type Delivery = {id:string;channel:string;recipient:string;state:string;dueAt:string};
export function InvoiceLines({lines,currency}:{lines:InvoiceLine[];currency:string}) {
  const {t}=useWebLocale();
  return <table><thead><tr>{['Description','Quantity','Unit price','Amount'].map(k=><th key={k}>{t(k)}</th>)}</tr></thead>
    <tbody>{lines.map((l,i)=><tr key={i}><td>{l.description}</td><td>{l.quantity}</td>
      <td>{amount(l.unitPriceMinor,currency)}</td><td>{amount(l.totalMinor,currency)}</td></tr>)}</tbody></table>;
}
export function InvoiceFocus({invoice,revision,open,setOpen,run}:{invoice:Invoice;revision:number;open:boolean;setOpen:(value:boolean)=>void;run:Run}) {
  const {t}=useWebLocale(), {portalOrigin}=useWorkspace(), mutate=useBillingMutation();
  const tenant=useBillingRead<{tenantId:string}>('{result:officePaymentStatus}',{},0)?.data?.tenantId;
  const lines=useBillingRead<InvoiceLine[]>('query($id:ID!){result:officeInvoiceLines(invoiceId:$id)}',{id:invoice.id},revision);
  const delivery=useBillingRead<{recipients:Recipient[];deliveries:Delivery[]}>('query($id:ID!){result:invoiceDeliveryWorkspace(invoiceId:$id)}',{id:invoice.id},revision);
  const [channel,setChannel]=useState('email'), [choice,setChoice]=useState('');
  const drawer=useRef<HTMLFormElement>(null);
  useEffect(()=>{if(open)drawer.current?.scrollIntoView({block:'center'});},[open]);
  const recipients=delivery?.data?.recipients.filter(r=>r.channel===channel) ?? [];
  const recipient=recipients.find(r=>r.id===choice) ?? recipients[0];
  return <>
    {lines?.error && <p role="alert">{lines.error}</p>}
    {lines?.data && <InvoiceLines lines={lines.data} currency={invoice.currency}/>}
    <button type="button" onClick={()=>void run(async()=>{
      const file=await mutate<{pdf:string}>('printInvoiceBatch','InvoicePrintInput',{invoiceIds:[invoice.id],labels:false});
      downloadPdf(file.pdf,invoice.number+'.pdf');
    },t('PDF downloaded.'))}>{t('Download PDF')}</button>
    <button type="button" disabled={!tenant} onClick={()=>void run(async()=>{
      const url=new URL('/',portalOrigin); url.searchParams.set('tenant',tenant!);url.searchParams.set('kind','invoice');url.searchParams.set('document',invoice.id);
      await navigator.clipboard.writeText(url.href);
    },t('Payment link copied.'))}>{t('Copy payment link')}</button>
    <button type="button" aria-expanded={open} onClick={()=>setOpen(!open)}>{t('Send / Resend')}</button>
    {delivery?.error && <p role="alert">{delivery.error}</p>}
    {open && <form ref={drawer} className="form" onSubmit={e=>{
      e.preventDefault(); if(!recipient)return; const f=new FormData(e.currentTarget);
      void run(async()=>{await mutate('deliverInvoice','SendInvoiceInput',{invoiceId:invoice.id,expectedRevision:invoice.revision,
        contactId:recipient.id,channel,message:String(f.get('message') || ''),includePdf:channel==='email' && f.has('pdf')});setOpen(false);},t('Invoice queued for delivery.'));
    }}>
      <label>{t('Channel')}<select value={channel} onChange={e=>{setChannel(e.target.value);setChoice('');}}><option value="email">Email</option><option value="sms">SMS</option></select></label>
      <label>{t('Recipient')}<select required value={recipient?.id || ''} onChange={e=>setChoice(e.target.value)}>
        {!recipients.length && <option value="">{t('No eligible recipient')}</option>}
        {recipients.map(r=><option key={r.id} value={r.id}>{r.name} · {r.address}</option>)}</select></label>
      <label>{t('Customer message')}<textarea name="message" maxLength={channel==='sms'?1500:6000}/></label>
      {channel==='email' && <label><input name="pdf" type="checkbox" defaultChecked/>{t('Attach PDF')}</label>}
      <button disabled={!recipient}>{t('Send invoice')}</button>
    </form>}
    <h3>{t('Delivery history')}</h3><ol>{delivery?.data?.deliveries.map(d=><li key={d.id}>
      {new Date(d.dueAt).toLocaleString()} · {d.channel} · {d.recipient} · {t(d.state)}</li>)}</ol>
  </>;
}
