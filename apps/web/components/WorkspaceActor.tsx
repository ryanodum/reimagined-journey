'use client';
import { createContext, useCallback, useContext, type ReactNode } from 'react';
import { graph } from '../lib/staff';

const WorkspaceActor = createContext<string | null>(null);

export function WorkspaceActorProvider({ actor, children }: { actor: string; children: ReactNode }) {
  return <WorkspaceActor.Provider value={actor}>{children}</WorkspaceActor.Provider>;
}

export function useWorkspaceActor(): string {
  const actor = useContext(WorkspaceActor);
  if (!actor) throw new Error('The signed-in workspace is unavailable. Reload this page.');
  return actor;
}

export function useWorkspaceGraph() {
  const actor = useWorkspaceActor();
  return useCallback(<T,>(query: string, variables: Record<string, unknown> = {}, signal?: AbortSignal) =>
    graph<T>(query, variables, signal, actor), [actor]);
}
