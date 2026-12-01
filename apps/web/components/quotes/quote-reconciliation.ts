/** Three-way reconciliation of editor values. Identified lines/sections/reviews are compared by ID. */
export type Choice = 'mine' | 'saved';
export interface Difference {
  path: string;
  label: string;
  mine: unknown;
  saved: unknown;
  conflicting: boolean;
}
type Row = Record<string, unknown> & { id: string };
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const rows = (value: unknown): value is Row[] =>
  Array.isArray(value) && value.every(row => record(row) && typeof row.id === 'string');
const same = (a: unknown,b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const spaced = (key: string) => key.replace(/([a-z])([A-Z])/g,'$1 $2');
const labels: Record<string,string> = { name:'Item name', price:'Unit price', cost:'Unit cost', terms:'Terms', clientMessage:'Customer message' };

export function reconcileDraft<T extends object>(base: T, mine: T, saved: T, choices: Record<string, Choice> = {}) {
  const differences: Difference[]=[];
  function change(path:string, label:string, before:unknown, local:unknown, remote:unknown) {
    const conflicting=!same(before,remote) && !same(local,remote);
    differences.push({path,label,mine:local,saved:remote,conflicting});
    return conflicting && choices[path]!=='mine' ? remote : local;
  }
  function merge(path:string,label:string,before:unknown,local:unknown,remote:unknown): unknown {
    if (same(before,local) || same(local,remote)) return remote;
    if (rows(before) && rows(local) && rows(remote) && ['lines','sections','reviews'].includes(path)) {
      const byId=(items: Row[])=>new Map(items.map(row=>[row.id,row]));
      const b=byId(before), l=byId(local), r=byId(remote), retained=new Map<string,unknown>();
      for(const id of new Set([...r.keys(),...l.keys(),...b.keys()])) {
        const row=l.get(id) ?? r.get(id) ?? b.get(id)!;
        const qualifier=String(b.get(id)?.name ?? row.name ?? row.title ?? row.author ?? id);
        const merged=merge(path+'.'+id, label+' · '+qualifier,b.get(id),l.get(id),r.get(id));
        if (merged!==undefined) retained.set(id,merged);
      }
      const ids=(items:Row[])=>items.map(row=>row.id).filter(id=>retained.has(id));
      // Compare order among surviving common rows, independently of concurrent insertions and removals.
      const common=(items:Row[])=>ids(items).filter(id=>b.has(id)&&l.has(id)&&r.has(id));
      const baseOrder=common(before),localOrder=common(local),savedOrder=common(remote);
      const localMoved=!same(baseOrder,localOrder);
      let preferLocal=localMoved || (local.some(row=>!b.has(row.id)) && same(baseOrder,savedOrder));
      if(localMoved && !same(baseOrder,savedOrder) && !same(localOrder,savedOrder)) {
        const key=path+'.order';
        const names=(list:Row[])=>ids(list).map(id=>String(retained.get(id) && (l.get(id)?.name ?? r.get(id)?.title ?? id)));
        differences.push({path:key,label:label+' order',mine:names(local),saved:names(remote),conflicting:true});
        preferLocal=choices[key]==='mine';
      }
      const order=ids(preferLocal?local:remote), other=ids(preferLocal?remote:local);
      for(let i=0;i<other.length;i++) {
        const id=other[i];
        if(order.includes(id)) continue;
        const next=other.slice(i+1).find(candidate=>order.includes(candidate));
        order.splice(next===undefined?order.length:order.indexOf(next),0,id);
      }
      return order.map(id=>retained.get(id));
    }
    if(record(before)&&record(local)&&record(remote)) {
      const merged:Record<string,unknown>={...remote};
      for(const key of new Set([...Object.keys(before),...Object.keys(local)])) {
        const field=labels[key] ?? spaced(key);
        const v=merge(path?path+'.'+key:key,label?label+' · '+field:field,before[key],local[key],remote[key]);
        if(v===undefined) delete merged[key]; else merged[key]=v;
      }
      return merged;
    }
    return change(path,label,before,local,remote);
  }
  const merged=merge('','',base,mine,saved) as T;
  return {merged,differences,ready:differences.every(d=>!d.conflicting || !!choices[d.path])};
}

export function describeDraftValue(value: unknown):string {
  if(value===undefined) return 'Removed';
  if(value===null || value==='') return 'Empty';
  if(typeof value==='boolean') return value?'Yes':'No';
  if(Array.isArray(value)) return value.map(describeDraftValue).join(', ') || 'None';
  if(record(value)) return Object.entries(value).filter(([key])=>key!=='id').map(([k,v])=>spaced(k)+' = '+describeDraftValue(v)).join(', ');
  return String(value);
}
