import {ArrivalStatus} from './status';
export const metadata={title:'Service arrival',referrer:'no-referrer' as const,robots:{index:false,follow:false}};
export default async function Page({params}:{params:Promise<{token:string}>}){return <main className="public-message fw-card"><h1>Your technician’s arrival</h1><ArrivalStatus token={(await params).token}/></main>;}

