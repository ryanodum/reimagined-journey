import {url} from '../transport';

export async function saveRecordFile(path:string,name:string){
  const link=document.createElement('a');
  link.href=url(path);
  link.download=name;
  document.body.appendChild(link);
  link.click();
  link.remove();
}
