import { ReplyAlerts } from '../../../components/notices/ServiceNotices';
import Link from 'next/link';
import { CommunicationsLanding } from '../../../components/CommunicationInbox';
export default function Page() {
  return (
    <>
      <nav className="actions">
        <Link href="/communications/compose">Email a customer</Link>
        <Link href="/settings/reminders">Message settings</Link>
      </nav>
      <ReplyAlerts />
      <CommunicationsLanding />
    </>
  );
}
