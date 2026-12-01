import ReportSchedules from '../../../../components/ReportSchedules';
import BusinessInsights from '../../../../components/BusinessInsights';
import Reports from '../../../../components/Reports';
export default async function ReportsPage({ params }: { params: Promise<{ key?: string[] }> }) {
  const key = (await params).key?.[0];
  if(key==='schedules') return <ReportSchedules/>;
  if (key === 'insights' || key === 'geography') return <BusinessInsights geography={key === 'geography'} />;
  return <Reports key={key??'overview'} initialKey={key} />;
}
