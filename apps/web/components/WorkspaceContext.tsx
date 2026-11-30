'use client';
import { createContext, useContext } from 'react';
export const WorkspaceContext = createContext({ role: '', portalOrigin: '' });
export function useWorkspace() {
  return useContext(WorkspaceContext);
}
