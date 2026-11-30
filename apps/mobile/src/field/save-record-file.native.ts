import {File,Directory,Paths} from 'expo-file-system';
import {randomUUID} from 'expo-crypto';
import {fieldUploadHeaders,url} from '../transport';

export async function saveRecordFile(path:string,name:string){
  const directory=await Directory.pickDirectoryAsync();
  const target=new File(directory,name);
  if(target.exists)throw new Error('A file with this name already exists in that folder.');
  const stage=new File(Paths.cache,'field-download-'+randomUUID());
  try{
    await File.downloadFileAsync(url(path),stage,{headers:fieldUploadHeaders()});
    if(target.exists)throw new Error('A file with this name already exists in that folder.');
    stage.copy(target);
  }finally{if(stage.exists)stage.delete();}
}
