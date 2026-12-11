import { notFound } from 'next/navigation';
import { HelpGuideArticle } from '../../../../components/SupportWorkspace';
import {
  isSupportTopic, listSupportGuides, localizeSupportGuide, type SupportTopic,
} from '../../../../../../packages/domains/src/support-guides';

function edition(topic: SupportTopic, locale: 'en' | 'es') {
  const guide = localizeSupportGuide(topic, locale);
  const related = listSupportGuides(locale)
    .filter(other => other.category === guide.category && other.topic !== topic)
    .slice(0, 3)
    .map(({ href, title, readMinutes }) => ({ href, title, readMinutes }));
  return { guide, related };
}

export default async function Guide({ params }: { params: Promise<{ topic: string }> }) {
  const { topic } = await params;
  if (!isSupportTopic(topic)) notFound();
  return <HelpGuideArticle editions={{ en: edition(topic, 'en'), es: edition(topic, 'es') }}
    showClientVideo={topic === 'clients'} />;
}
