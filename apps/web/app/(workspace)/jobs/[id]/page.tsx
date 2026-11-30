import {JobRecord} from '../../../../components/jobs/JobRecord';
export default async function Page({params}:{params:Promise<{id:string}>}){return <JobRecord id={(await params).id}/>}
