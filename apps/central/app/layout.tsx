import type { ReactNode } from 'react';
import '@fsm/ui/fieldwork.css';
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
