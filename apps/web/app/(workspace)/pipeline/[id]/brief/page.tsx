import { Pipeline } from '../../../../../components/Pipeline';
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return <Pipeline initialId={(await params).id} />;
}
