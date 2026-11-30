import {QuoteEditor} from '../../../../components/quotes/QuoteEditor';
export const metadata={title:'Edit quote'};
export default async function Page({params}:{params:Promise<{id:string}>}){return <QuoteEditor id={(await params).id}/>;}
