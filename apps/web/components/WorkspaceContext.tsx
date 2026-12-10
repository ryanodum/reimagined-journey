'use client';
import { createContext, useContext } from 'react';
export const WorkspaceContext = createContext({ role: '', portalOrigin: '', legacyModules: false });
export function useWorkspace() {
  return useContext(WorkspaceContext);
}
