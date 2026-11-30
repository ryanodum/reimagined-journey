import { Review } from '../../../../components/Review';
export const metadata={title:'Review request'};
export default async function Page({params}:{params:Promise<{id:string}>}){return <Review id={(await params).id}/>;}
