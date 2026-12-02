import { NewQuote } from '../../../../components/quotes/QuoteDirectory';
export const metadata={title:'New quote'};
export default async function Page({searchParams}:{searchParams:Promise<{client?:string;q?:string}>}) {
  const {client,q}=await searchParams;
  return <NewQuote initialClientId={typeof client==='string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(client)?client:undefined}
    initialSearch={typeof q==='string'?q.slice(0,200):''}/>;
}
