import { notFound, redirect } from 'next/navigation';
export const dynamic = 'force-dynamic';
export default function Home() {
  const token = process.env.FSM_DEFAULT_FORM_TOKEN;
  if (token) redirect('/book/' + encodeURIComponent(token));
  notFound();
}
