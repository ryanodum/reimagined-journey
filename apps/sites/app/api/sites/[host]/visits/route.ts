import {attribution} from '../../attribution';
export async function POST(req:Request,{params}:{params:Promise<{host:string}>}){return attribution(req,(await params).host);}
