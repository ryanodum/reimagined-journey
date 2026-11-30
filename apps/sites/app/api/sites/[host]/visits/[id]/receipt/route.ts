import {attribution} from '../../../../attribution';
export async function POST(req:Request,{params}:{params:Promise<{host:string;id:string}>}){const {host,id}=await params;return attribution(req,host,id);}
