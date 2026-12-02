export async function staffPost<T>(action: 'login' | 'confirmLogin' | 'recover' | 'resetPassword' | 'enrollSms' | 'changePhone' | 'recoverPhone' | 'confirmRecoveredPhone' | 'logout' | 'graphql' | 'invite' | 'invitationList' | 'invitationPreview' | 'invitationAccept', body: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch('/api/staff/' + action, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    });
  } catch {
    throw new Error('Connection interrupted. Check your connection and try again.');
  }
  if (response.status === 401 && action !== 'login') {
    window.location.assign('/login');
    throw new Error('Your session expired. Sign in again.');
  }
  if (!response.ok) {
    const value = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(
      response.status === 401
        ? 'Check your workspace ID, email and password.'
        : (value?.error?.message ?? 'The action could not be completed.')
    );
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export class StaffGraphError extends Error {
  readonly code?: string;
  constructor(message: string, code?: string) { super(message); this.code = code; }
}

export async function graph<T>(query: string, variables: Record<string, unknown> = {}) {
  const value = await staffPost<{ data?: T; errors?: { message: string; extensions?: { code?: string } }[] }>(
    'graphql',
    { query, variables }
  );
  if (value.errors?.length) {
    const issue = value.errors[0];
    if (issue.extensions?.code === 'FORBIDDEN')
      throw new StaffGraphError('Your role does not have access to this action.', issue.extensions.code);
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
