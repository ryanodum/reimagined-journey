import {NewRequest} from '../../../../components/NewRequest';
export default async function Page({searchParams}:{searchParams:Promise<{client?:string}>}) {
  return <NewRequest initialClient={(await searchParams).client}/>;
}
