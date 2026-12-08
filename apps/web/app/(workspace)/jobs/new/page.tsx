import {NewJob} from '../../../../components/jobs/NewJob';
export default async function Page({searchParams}:{searchParams:Promise<{client?:string}>}){return <NewJob initialClient={(await searchParams).client}/>}
