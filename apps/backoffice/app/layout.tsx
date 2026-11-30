import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import '@fontsource/dm-sans/400.css';
import '@fontsource/dm-sans/600.css';
import './style.css';
export const metadata: Metadata = { title: 'Fieldwork · Bookkeeping' };
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
