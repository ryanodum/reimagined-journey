import {ServiceResponse} from '../../../components/ServiceResponse';
export const metadata={referrer:'no-referrer' as const,robots:{index:false,follow:false}};
export default async function Page({params}:{params:Promise<{token:string}>}){return <ServiceResponse kind='appointment' token={(await params).token}/>;}
