import { useState } from 'react';

// Keep an uncertain command replayable while the operator works on another form.
export function createCommandIntent() {
  const pending = new Map<string | HTMLFormElement, { payload: string; id: string }>();
  return {
    id(operation: string, input: object, form?: HTMLFormElement) {
      const key = form ?? operation;
      const payload = JSON.stringify([operation, input]);
      const previous = pending.get(key);
      if (previous?.payload === payload) return previous.id;
      const id = crypto.randomUUID();
      pending.set(key, { payload, id });
      return id;
    },
    acknowledge(operation: string, form?: HTMLFormElement) {
      pending.delete(form ?? operation);
    },
  };
}

export function useCommandIntent() {
  return useState(createCommandIntent)[0];
}
