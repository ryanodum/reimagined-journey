import {JobAgreements} from '../../../../../components/JobAgreements';
export default async function Page({params}:{params:Promise<{id:string}>}){return <JobAgreements jobId={(await params).id} kind="service_contract"/>;}
