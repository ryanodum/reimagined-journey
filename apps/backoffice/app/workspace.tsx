'use client';

import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { FieldworkWordmark } from '@fsm/ui/brand';

export default function OperatorWorkspace({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  return (
    <div className="operator-shell">
      <aside className="operator-rail">
        <a className="operator-brand" href="/" aria-label="Fieldwork bookkeeping">
          <FieldworkWordmark />
        </a>
        <nav aria-label="Backoffice navigation">
          <a href="/" aria-current={pathname === '/' ? 'page' : undefined}>
            Bookkeeping
          </a>
          <a href="/support" aria-current={pathname === '/support' ? 'page' : undefined}>
            Support desk
          </a>
        </nav>
      </aside>
      {children}
    </div>
  );
}
