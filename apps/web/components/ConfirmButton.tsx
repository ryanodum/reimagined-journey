'use client';
import { useState } from 'react';
import { useWebLocale } from './WebLocale';

export function ConfirmButton({
  label,
  record,
  disabled,
  onConfirm,
}: {
  label: string;
  record: string;
  disabled?: boolean;
  onConfirm: (button: HTMLButtonElement) => void;
}) {
  const { t } = useWebLocale();
  const [pending, setPending] = useState<string | null>(null);
  if (pending !== record)
    return (
      <button type="button" disabled={disabled} onClick={() => setPending(record)}>
        {label}
      </button>
    );
  return (
    <span>
      {label} · {record}?{' '}
      <button
        type="button"
        disabled={disabled}
        onClick={(e) => {
          setPending(null);
          onConfirm(e.currentTarget);
        }}
      >
        {t('Confirm')}
      </button>{' '}
      <button type="button" disabled={disabled} onClick={() => setPending(null)}>
        {t('Cancel')}
      </button>
    </span>
  );
}
