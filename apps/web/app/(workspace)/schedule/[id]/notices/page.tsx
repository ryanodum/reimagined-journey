import {AppointmentActions} from '../../../../../components/notices/ServiceNotices';
export default async function Page({params}:{params:Promise<{id:string}>}){return <AppointmentActions id={(await params).id}/>;}
