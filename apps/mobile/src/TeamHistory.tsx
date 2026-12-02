import {useEffect,useState} from 'react';
import { FieldText as Text } from './FieldText';
import {View} from 'react-native';
import {graph,describe} from './transport';
import {t,currentLanguage,stateLabel} from './locale';
import {Button,Heading,Notice,s} from './ui';
type Event={id:string;eventType:string;label:string;actor:string;objectId:string;objectType:string;at:string;changes:{field:string;from:string|null;to:string|null}[]};
export function TeamHistory(){
 const [events,rows]=useState<Event[]>([]),[target,select]=useState<Event|null>(null),[err,error]=useState(''),[busy,spin]=useState(false),[reload,again]=useState(0);
 useEffect(()=>{let alive=true;spin(true);error('');const selection='id eventType label actor objectId objectType at changes{field from to}';
 (target?graph<{recordHistory:Event[]}>('query($id:ID!,$t:String!){recordHistory(type:$t,id:$id){'+selection+'}}',{id:target.objectId,t:target.objectType}).then(r=>r.recordHistory):graph<{activityFeed:Event[]}>('{activityFeed{'+selection+'}}').then(r=>r.activityFeed)).then(r=>{if(alive)rows(r)}).catch(e=>{if(alive)error(describe(e))}).finally(()=>{if(alive)spin(false)});return()=>{alive=false};},[target,reload]);
 return <View style={s.stack}><Heading>{t(target?'Record history':'Account activity')}</Heading>{target&&<Button variant="text" onPress={()=>select(null)}>{t('Back to activity')}</Button>}
 <Button variant="text" disabled={busy} onPress={()=>again(n=>n+1)}>{t('Refresh')}</Button><Notice text={err} error/>
 {!busy&&!err&&!events.length&&<Text>{t('No activity is visible.')}</Text>}
 {events.map(e=><View key={e.id}><Text>{new Date(e.at).toLocaleString(currentLanguage())} · {e.actor}</Text><Text>{t(e.eventType.replaceAll('.',' '))}</Text>{target?<>{e.changes.map(c=><Text key={c.field}>{stateLabel(c.field)} · {c.from??'—'} → {c.to??'—'}</Text>)}</>:<Button variant="text" onPress={()=>select(e)}>{e.label}</Button>}</View>)}</View>;
}
