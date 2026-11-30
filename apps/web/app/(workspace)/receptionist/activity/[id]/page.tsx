import {Receptionist} from '../../../../../components/Receptionist';export default async function Page({params}:{params:Promise<{id:string}>}){return <Receptionist id={(await params).id}/>;}
