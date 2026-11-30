import Hub from '../components/Hub';
export const dynamic='force-dynamic';
export default function Page(){
  return <Hub sitesOrigin={process.env.FSM_SITES_ORIGIN??'http://127.0.0.1:3101'}/>;
}
