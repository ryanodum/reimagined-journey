'use client';
import { useEffect, useState } from 'react';
import { graph, message } from './staff';

export function useStaffRead<T>(
  query: string,
  variables: Record<string, unknown>,
  revision: number,
  enabled = true,
  retainFor?: string,
  delayMs = 0
) {
  const serialized = JSON.stringify(variables);
  const key = JSON.stringify([query, serialized, revision]);
  const [state, setState] = useState<{ key: string; retainFor?: string; data?: T; error?: string }>();
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const fetchResult = () => graph<{ result: T }>(query, JSON.parse(serialized), controller.signal)
      .then(({ result }) => {
        if (!controller.signal.aborted) setState({ key, retainFor, data: result });
      })
      .catch((e) => {
        if (!controller.signal.aborted) setState({ key, error: message(e) });
      });
    const timer = delayMs ? setTimeout(fetchResult, delayMs) : undefined;
    if (!delayMs) void fetchResult();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, serialized, key, enabled, retainFor, delayMs]);
  return enabled && (state?.key === key || (retainFor && state?.retainFor === retainFor)) ? state : undefined;
}

export function useSearchValue(input: string) {
  const [settled, setSettled] = useState(input);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(input), 160);
    return () => clearTimeout(timer);
  }, [input]);
  return input === '' ? '' : settled;
}
