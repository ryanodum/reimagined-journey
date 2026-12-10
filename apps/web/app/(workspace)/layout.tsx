import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { apiOrigin, staffCookie } from '../../lib/origin';
import { WorkspaceActorProvider } from '../../components/WorkspaceActor';
import { workspaceActorKey } from '../../../../packages/contracts/src/workspace-actor';
import { legacyModulesEnabled } from '../../../../packages/contracts/src/launch-scope.ts';
import {WebLocaleProvider} from '../../components/WebLocale';
import { Shell } from '../../components/Shell';
export const dynamic = 'force-dynamic';
export default async function Workspace({ children }: { children: ReactNode }) {
  const bearer = (await cookies()).get(staffCookie)?.value;
  if (!bearer) redirect('/login');
  const response = await fetch(apiOrigin() + '/v1/me', {
    headers: { authorization: 'Bearer ' + bearer },
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
  });
  if (response.status === 401 || response.status === 403) redirect('/login');
  if (!response.ok) throw new Error('Could not load your workspace.');
  const viewer = (await response.json()) as { roleKey: string; preferredLocale:string; tenantId:string; memberId:string };
  const portalOrigin = new URL(process.env.FSM_PORTAL_ORIGIN ?? 'http://127.0.0.1:3102').origin;
  return (
    <WebLocaleProvider initial={viewer.preferredLocale==='es'?'es':'en'}><Shell role={viewer.roleKey} portalOrigin={portalOrigin} legacyModules={legacyModulesEnabled()}>
      <WorkspaceActorProvider actor={workspaceActorKey(viewer)}>{children}</WorkspaceActorProvider>
    </Shell></WebLocaleProvider>
  );
}
