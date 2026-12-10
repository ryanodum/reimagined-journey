import Link from 'next/link';
import { notFound } from 'next/navigation';
import { HelpSupportLabel } from '../../../../components/SupportWorkspace';
import { supportGuides, type SupportTopic } from '../../../../../../packages/domains/src/support-guides';
export default async function Guide({ params }: { params: Promise<{ topic: string }> }) {
  const { topic } = await params;
  if (!Object.hasOwn(supportGuides, topic)) notFound();
  const guide = supportGuides[topic as SupportTopic];
  return (
    <main>
      <Link href="/support"><HelpSupportLabel /></Link>
      <header className="pagehead">
        <h1>{guide.heading}</h1>
      </header>
      <article className="panel">
        {topic === 'clients' && (
          <video
            controls
            preload="metadata"
            style={{ width: '100%', maxWidth: 800 }}
            aria-label="Finding a customer on desktop and mobile"
          >
            <source src="/help/client-directory.mp4" type="video/mp4" />
            <track default kind="captions" srcLang="en" label="English" src="/help/client-directory.vtt" />
          </video>
        )}
        <ol>
          {guide.steps.map((step) => (
            <li style={{ margin: '1rem 0' }} key={step}>
              {step}
            </li>
          ))}
        </ol>
        <Link href={guide.href}>Open {guide.page}</Link>
      </article>
    </main>
  );
}
