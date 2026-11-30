import {TeamActivity} from '../../../../../components/TeamActivity';
export default async function History({params}:{params:Promise<{type:string;id:string}>}){return <TeamActivity record={await params}/>;}
