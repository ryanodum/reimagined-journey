'use client';
import { useEffect, useState } from 'react';
import { graph, message } from './staff';

export function useStaffRead<T>(
  query: string,
  variables: Record<string, unknown>,
  revision: number,
  enabled = true
) {
  const serialized = JSON.stringify(variables);
  const key = JSON.stringify([query, serialized, revision]);
  const [state, setState] = useState<{ key: string; data?: T; error?: string }>();
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    graph<{ result: T }>(query, JSON.parse(serialized), controller.signal)
      .then(({ result }) => {
        if (!controller.signal.aborted) setState({ key, data: result });
      })
      .catch((e) => {
        if (!controller.signal.aborted) setState({ key, error: message(e) });
      });
    return () => controller.abort();
  }, [query, serialized, key, enabled]);
  return enabled && state?.key === key ? state : undefined;
}

export function useSearchValue(input: string) {
  const [settled, setSettled] = useState(input);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(input), 160);
    return () => clearTimeout(timer);
  }, [input]);
  return input === '' ? '' : settled;
}
