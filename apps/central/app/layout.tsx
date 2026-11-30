import type { ReactNode } from 'react';
import '@fontsource/dm-sans/400.css';
import '@fontsource/dm-sans/600.css';
import '@fontsource/source-serif-4/400.css';
import './style.css';
export const metadata = {
  title: 'Fieldwork Central',
  description: 'Head-office workspace for linked field service locations.',
};
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
