import {WebsiteEditor} from '../../../components/websites/WebsiteEditor';
export default function Page(){return <WebsiteEditor suffix={process.env.FSM_SITE_SUFFIX??'fieldwork.localhost'} sitesOrigin={process.env.FSM_SITES_ORIGIN??'http://127.0.0.1:3101'}/>;}
