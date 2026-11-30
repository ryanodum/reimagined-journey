import { ClientRecord } from '../../../../components/ClientRecord';
export const metadata={title:'Client record'};
export default async function Page({params}:{params:Promise<{id:string}>}){return <ClientRecord id={(await params).id}/>;}
