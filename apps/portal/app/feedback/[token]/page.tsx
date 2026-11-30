import {ServiceResponse} from '../../../components/ServiceResponse';
export const metadata={referrer:'no-referrer' as const,robots:{index:false,follow:false}};
export default async function Page({params}:{params:Promise<{token:string}>}){return <ServiceResponse kind='survey' token={(await params).token}/>;}
