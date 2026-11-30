import { FormBuilder } from '../../../components/FormBuilder';
export const metadata={title:'Booking forms'};
export default function Forms(){
  const configured=process.env.FSM_SITES_ORIGIN??'http://127.0.0.1:3101';
  const site=new URL(configured);
  if(!['https:','http:'].includes(site.protocol)||site.username||site.password)throw new Error('Invalid customer site origin.');
  return <FormBuilder sitesOrigin={site.origin}/>;
}
