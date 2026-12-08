import VoipPanel from '../../../../components/VoipPanel';
export default async function Page({searchParams}:{searchParams:Promise<{call?:string}>}) {
  const {call}=await searchParams;
  return <><nav><a href="/communications/phone/qa">Call quality scorecards</a></nav><VoipPanel initialCall={call}/></>;
}
