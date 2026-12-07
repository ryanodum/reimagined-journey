import {JobRecord} from '../../../../../components/jobs/JobRecord';
import {JobAgreements} from '../../../../../components/JobAgreements';
export default async function Page({params}:{params:Promise<{id:string}>}){return <><JobRecord id={(await params).id} section="change-orders"/><JobAgreements jobId={(await params).id} kind="change_order" collapsible/></>}
