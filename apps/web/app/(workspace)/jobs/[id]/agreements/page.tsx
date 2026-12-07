import {JobAgreements} from '../../../../../components/JobAgreements';
import {WaiversPanel} from '../../../../../components/WaiversPanel';
export default async function Page({params}:{params:Promise<{id:string}>}) {
  const {id}=await params;
  return <><WaiversPanel jobId={id}/><JobAgreements jobId={id} kind="service_contract"/></>;
}
