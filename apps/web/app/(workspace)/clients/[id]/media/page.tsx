import { Library } from '../../../../../components/media-library/Library';
export const metadata = { title: 'Client files and media' };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return <Library clientId={(await params).id} />;
}
