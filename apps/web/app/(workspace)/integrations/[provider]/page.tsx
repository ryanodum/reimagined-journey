import { ProviderWorkspace } from '../../../../components/ProviderWorkspace';
export default async function Page({ params }: { params: Promise<{ provider: string }> }) {
  return <ProviderWorkspace provider={(await params).provider} />;
}
