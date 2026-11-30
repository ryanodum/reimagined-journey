import {QuoDialer} from '../../../../../components/CommunicationsPartners';
export default async function Page({params}:{params:Promise<{id:string}>}){return <QuoDialer clientId={(await params).id}/>;}
