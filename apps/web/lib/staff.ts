import { expectedWorkspaceHeader } from '../../../packages/contracts/src/workspace-actor.ts';
export class StaffTransportError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterMs = 0) { super(message); }
}

export async function staffPost<T>(
  action:
    | 'beginOwnership'
    | 'confirmOwnership'
    | 'login'
    | 'confirmLogin'
    | 'recover'
    | 'resetPassword'
    | 'enrollTotp'
    | 'verifyTotp'
    | 'disableTotp'
    | 'enrollSms'
    | 'changePhone'
    | 'recoverPhone'
    | 'confirmRecoveredPhone'
    | 'logout'
    | 'graphql'
    | 'invite'
    | 'invitationList'
    | 'invitationPreview'
    | 'invitationAccept',
  body: unknown,
  signal?: AbortSignal,
  expectedActor?: string,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch('/api/staff/' + action, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(expectedActor ? { [expectedWorkspaceHeader]: expectedActor } : {}),
      },
      body: JSON.stringify(body),
      cache: 'no-store',
      signal,
    });
  } catch {
    throw new StaffTransportError('Connection interrupted. Check your connection and try again.', 0);
  }
  if (response.status === 401 && action !== 'login') {
    window.location.assign('/login');
    throw new Error('Your session expired. Sign in again.');
  }
  if (!response.ok) {
    const value = (await response.json().catch(() => null)) as {
      error?: { code?: string; message?: string };
    } | null;
    if (response.status === 409 && value?.error?.code === 'WORKSPACE_CHANGED')
      throw new StaffGraphError(value.error.message ?? 'Reload your active workspace.', 'WORKSPACE_CHANGED');
    const retry = response.headers.get('retry-after');
    const seconds = retry && /^\d+$/.test(retry) ? Number(retry) : 0;
    throw new StaffTransportError(
      response.status === 401
        ? 'Check your workspace ID, email and password.'
        : (value?.error?.message ?? 'The action could not be completed.'),
      response.status,
      seconds * 1000,
    );
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export class StaffGraphError extends Error {
  readonly code?: string;
  constructor(message: string, code?: string) { super(message); this.code = code; }
}

export async function graph<T>(query: string, variables: Record<string, unknown> = {}, signal?: AbortSignal, expectedActor?: string) {
  const value = await staffPost<{ data?: T; errors?: { message: string; extensions?: { code?: string } }[] }>(
    'graphql',
    { query, variables }, signal, expectedActor
  );
  if (value.errors?.length) {
    const issue = value.errors[0];
    if (issue.extensions?.code === 'FORBIDDEN') {
      if (!query.includes('WorkspaceIdentity')) window.dispatchEvent(new Event('fieldwork:check-access'));
      throw new StaffGraphError('Your role does not have access to this action.', issue.extensions.code);
    }
    throw new StaffGraphError(issue.message, issue.extensions?.code);
  }
  if (!value.data) throw new Error('No result returned. Please try again.');
  return value.data;
}
export function message(error: unknown) {
  return error instanceof Error ? error.message : 'The action could not be completed.';
}
export function titleCase(value: string) {
  return value.replaceAll('_', ' ').replace(/^./, (c) => c.toUpperCase());
}
