import {PropertyReport} from '../../../../../components/PropertyReport';
export const metadata={title:'Property insights'};
export default async function Page({params}:{params:Promise<{id:string}>}){return <PropertyReport id={(await params).id}/>;}
