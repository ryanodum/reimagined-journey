import {MaterialWorkspace} from '../../../../../components/MaterialWorkspace';
export const metadata={title:'Supplier materials'};
export default async function Page({params}:{params:Promise<{id:string}>}){return <MaterialWorkspace jobId={(await params).id}/>;}
