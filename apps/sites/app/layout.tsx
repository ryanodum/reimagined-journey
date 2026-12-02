import type { ReactNode } from 'react';
import '@fsm/ui/fieldwork.css';
import '@fontsource/dm-sans/400.css';
import '@fontsource/dm-sans/600.css';
import './site.css';

export const metadata = { title: 'Online booking', robots: { index: false, follow: false } };
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
