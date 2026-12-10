import { Signup } from '../../components/Signup';
import { headers } from 'next/headers';
import { WebLocaleProvider } from '../../components/WebLocale';
export const metadata = { title: 'Start a free trial' };
export default async function SignupPage() {
  const preferred = (await headers()).get('accept-language')?.split(',')[0] ?? '';
  return (
    <WebLocaleProvider initial={/^es\b/i.test(preferred) ? 'es' : 'en'}>
      <Signup />
    </WebLocaleProvider>
  );
}
