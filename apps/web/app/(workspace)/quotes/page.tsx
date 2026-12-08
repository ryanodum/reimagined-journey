import { QuoteDirectory } from '../../../components/quotes/QuoteDirectory';
export const metadata={title:'Quotes'};
export default async function Page({searchParams}:{searchParams:Promise<{status?:string}>}){return <QuoteDirectory initialStatus={(await searchParams).status}/>;}
