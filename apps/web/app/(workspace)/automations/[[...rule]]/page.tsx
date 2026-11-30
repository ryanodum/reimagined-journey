import AutomationEditor from '../../../../components/AutomationEditor';
export default async function AutomationPage({ params }: { params: Promise<{ rule?: string[] }> }) {
  const { rule } = await params;
  return <AutomationEditor initialKey={rule?.[0]} />;
}
