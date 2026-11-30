'use client';
import { useEffect, useState } from 'react';
import { graph, message } from '../lib/staff';

const labels = { workerId: 'Worker', jobId: 'Job', accountingCode: 'Accounting code' } as const;
type Field = keyof typeof labels;
type Choice = { field: Field; value: string; label: string };
export type ExpenseFilters = Partial<Record<Field, string>>;

export default function ReportExpenseFields({
  value,
  onChange,
}: {
  value: ExpenseFilters;
  onChange: (next: ExpenseFilters) => void;
}) {
  const [choices, setChoices] = useState<Choice[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    graph<{ expenseFilterChoices: Choice[] }>('{expenseFilterChoices}')
      .then((result) => {
        if (live) setChoices(result.expenseFilterChoices);
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, []);
  return (
    <fieldset>
      <legend>Expense filters</legend>
      {error && <p role="alert">{error}</p>}
      {(Object.keys(labels) as Field[]).map((field) => (
        <label key={field}>
          {labels[field]}
          <select
            aria-label={labels[field]}
            value={value[field] || ''}
            onChange={(e) => onChange({ ...value, [field]: e.target.value })}
          >
            <option value="">All</option>
            {choices
              .filter((c) => c.field === field)
              .map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
          </select>
        </label>
      ))}
    </fieldset>
  );
}
