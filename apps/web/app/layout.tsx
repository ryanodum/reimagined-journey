import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import './style.css';
import './office-shell.css';
export const metadata: Metadata = {
  title: { default: 'Fieldwork', template: '%s · Fieldwork' },
  description: 'Field service workspace',
};
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
