import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import '@fsm/ui/fieldwork.css';
import './style.css';
import OperatorWorkspace from './workspace';
export const metadata: Metadata = { title: 'Fieldwork · Bookkeeping' };
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <OperatorWorkspace>{children}</OperatorWorkspace>
      </body>
    </html>
  );
}
