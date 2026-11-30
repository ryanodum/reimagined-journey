import {ContactNotices} from '../../../../../components/notices/ServiceNotices';
export default async function Page({params}:{params:Promise<{id:string}>}){return <ContactNotices id={(await params).id} job/>;}
