import * as React from 'react';

export { FieldworkWordmark } from './FieldworkWordmark';

type ButtonVariant = 'primary' | 'secondary' | 'quiet' | 'field' | 'brand';
type Tone = 'neutral' | 'done' | 'onsite' | 'driving' | 'attention' | 'late';

export function Button({
  variant = 'primary', className = '', type = 'button', ...props
}: React.ComponentProps<'button'> & { variant?: ButtonVariant }) {
  const variantClass = variant === 'primary' ? '' : ' fw-button--' + variant;
  return <button {...props} type={type} className={('fw-button' + variantClass + ' ' + className).trim()} />;
}

export function StatusBadge({ tone, children }: { tone: Tone; children: string }) {
  return <span className="fw-status" data-tone={tone}>{children}</span>;
}

/** Keep the table name and its keyboard-scrollable region available to assistive technology. */
export function DataTable({
  label, className = '', children, ...props
}: Omit<React.ComponentProps<'table'>, 'aria-label' | 'aria-labelledby'> & { label: string }) {
  return (
    <div className="fw-table-wrap" role="region" aria-label={label} tabIndex={0}>
      <table {...props} aria-label={label} className={('fw-table ' + className).trim()}>{children}</table>
    </div>
  );
}
