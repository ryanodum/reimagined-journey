import {CameraWorkspace} from '../../../../../components/CameraWorkspace';
export default async function Page({params}:{params:Promise<{id:string}>}){return <CameraWorkspace jobId={(await params).id}/>;}
