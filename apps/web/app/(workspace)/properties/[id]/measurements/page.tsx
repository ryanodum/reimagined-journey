import {RoofReports} from '../../../../../components/PropertyBids';
export default async function Page({params}:{params:Promise<{id:string}>}){return <RoofReports propertyId={(await params).id}/>;}
