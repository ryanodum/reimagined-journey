import {QuotePreview} from '../../../../../components/quotes/QuotePreview';
export const metadata={title:'Quote preview'};
export default async function Page({params}:{params:Promise<{id:string}>}){return <QuotePreview id={(await params).id}/>;}
