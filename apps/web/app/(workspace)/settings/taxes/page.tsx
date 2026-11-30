import { TaxSettings } from '../../../../components/TaxSettings';
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ kind?: string; id?: string; version?: string }>;
}) {
  const { kind, id, version } = await searchParams;
  const subject =
    kind && id && ['property', 'quote', 'job'].includes(kind)
      ? { kind, recordId: id, version: version ? Number(version) : undefined }
      : undefined;
  return <TaxSettings subject={subject} />;
}
