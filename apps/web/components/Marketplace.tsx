'use client';
import {useEffect,useState} from 'react';
import Link from 'next/link';
import {graph,message} from '../lib/staff';
type Listing={id:string;name:string;providerKey?:string;connectRoute?:string;regions:string[];scopes:string[]};
import {marketplaceDescriptions as purpose} from '../../../packages/contracts/src/marketplace-descriptions';
type Page={items:Listing[];next:string|null};
export function Marketplace() {
  const [page,setPage]=useState<Page|null>(null),[error,setError]=useState(''),[search,setSearch]=useState('');
  const [cursors,setCursors]=useState<(string|null)[]>([null]),[retry,setRetry]=useState(0);
  useEffect(()=>{
    let current=true;
    setPage(null);setError('');
    const timer=setTimeout(()=>void graph<{publishedMarketplace:Page}>(
      'query($search:String!,$after:ID){publishedMarketplace(search:$search,after:$after)}',{search,after:cursors.at(-1)}
    ).then(r=>{if(current)setPage(r.publishedMarketplace)}).catch(e=>{if(current)setError(message(e))}),search?180:0);
    return ()=>{current=false;clearTimeout(timer)};
  },[search,cursors,retry]);
  return <main className="page">
    <header className="page-head"><div><h1>App Marketplace</h1><p>Connect the services your team uses for sales, payroll, customer intake and dispatch.</p></div>
      <Link className="button" href="/developers">Developer applications</Link></header>
    <label>Find an integration<input type="search" value={search} onChange={e=>{setSearch(e.target.value);setCursors([null]);}}/></label>
    {error&&<p role="alert">{error} <button onClick={()=>setRetry(n=>n+1)}>Retry</button></p>}
    {!page&&!error&&<p role="status">Loading integrations…</p>}
    {page?.items.length===0&&<p>No integrations match this search.</p>}
    <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(min(260px,100%),1fr))',gap:16,marginTop:18}}>
      {page?.items.map(a=><article className="panel" key={a.id}><h2>{a.name}</h2>
        {a.providerKey && purpose[a.providerKey]&&<p>{purpose[a.providerKey]}</p>}
        {!!a.regions?.length&&<p>Available regions · {a.regions.join(', ')}</p>}
        {a.connectRoute?<Link className="button" href={a.connectRoute}>Configure {a.name}</Link>:<details>
          <summary>Application details</summary><p>To connect, open this application's authorization link and review its requested access.</p>
          <p>Available permissions · {a.scopes.join(', ')}</p><p>Client ID <code>{a.id}</code></p></details>}
      </article>)}
    </div>
    {(page?.next || cursors.length>1)&&<nav aria-label="Marketplace pages">
      <button disabled={!page||cursors.length===1} onClick={()=>setCursors(c=>c.slice(0,-1))}>Previous page</button>
      <button disabled={!page?.next} onClick={()=>{if(page?.next)setCursors(c=>[...c,page.next]);}}>Next page</button></nav>}
  </main>;
}
