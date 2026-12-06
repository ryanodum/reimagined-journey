/** Optional precondition for commands issued from an already-rendered staff workspace. */
export const expectedWorkspaceHeader = 'x-fieldwork-expected-actor';

export function workspaceActorKey(actor: { tenantId: string; memberId: string }): string {
  return actor.tenantId + '/' + actor.memberId;
}
