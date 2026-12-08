import { CommunicationInbox } from '../../../components/CommunicationInbox';
export default async function Page({searchParams}:{searchParams:Promise<{thread?:string;message?:string}>}) {
  const {thread,message}=await searchParams;
  return <CommunicationInbox key={thread} human initialThread={thread} initialMessage={message}/>;
}
