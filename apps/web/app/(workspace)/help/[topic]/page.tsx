import Link from 'next/link';
import { notFound } from 'next/navigation';
import { GuideCategory, HelpLabel, HelpSupportLabel } from '../../../../components/SupportWorkspace';
import { supportGuideIndex, supportGuides, type SupportTopic } from '../../../../../../packages/domains/src/support-guides';
export default async function Guide({ params }: { params: Promise<{ topic: string }> }) {
  const { topic } = await params;
  if (!Object.hasOwn(supportGuides, topic)) notFound();
  const guide = supportGuides[topic as SupportTopic];
  return (
    <main>
      <Link href="/support"><HelpSupportLabel /></Link>
      <header className="pagehead">
        <p><GuideCategory category={guide.category} /> · {guide.readMinutes} <HelpLabel en="min read" es="min de lectura" /></p>
        <h1>{guide.heading}</h1>
        <p>{guide.summary}</p>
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
        <aside><h2><HelpLabel en="Pro tip" es="Consejo práctico" /></h2><p>{guide.tip}</p></aside>
        <Link className="office-button dark" href={guide.href}><HelpLabel en="Open" es="Abrir" /> {guide.page}</Link>
      </article>
      <nav aria-labelledby="related-guides" className="panel">
        <h2 id="related-guides"><HelpLabel en="Related guides" es="Guías relacionadas" /></h2>
        <ul>{supportGuideIndex.filter(g => g.category === guide.category && g.topic !== topic).map(g =>
          <li key={g.topic}><Link href={g.href}>{g.title}</Link> · {g.readMinutes} min</li>)}</ul>
      </nav>
    </main>
  );
}
