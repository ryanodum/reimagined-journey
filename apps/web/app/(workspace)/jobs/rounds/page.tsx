import {ServiceRounds} from '../../../../components/jobs/Rounds';
export default async function Page({searchParams}:{searchParams:Promise<{job?:string}>}){return <ServiceRounds selected={(await searchParams).job}/>}
