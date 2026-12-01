import { NewClient } from '../../../../components/NewClient';
export const metadata = { title: 'Add client' };
export default async function Page({searchParams}:{searchParams:Promise<{from?:string;q?:string}>}) {
  const params=await searchParams, fromQuote=params.from==='quote';
  return <NewClient fromQuote={fromQuote} initialName={fromQuote && typeof params.q==='string'?params.q.slice(0,200):''}/>;
}
