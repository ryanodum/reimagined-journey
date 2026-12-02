export type OfficeGlyph =
  | 'brand'
  | 'switch'
  | 'plus'
  | 'down'
  | 'search'
  | 'today'
  | 'schedule'
  | 'clients'
  | 'requests'
  | 'quotes'
  | 'jobs'
  | 'invoices'
  | 'team'
  | 'reports'
  | 'settings'
  | 'help'
  | 'right'
  | 'time'
  | 'map'
  | 'more';
export function OfficeIcon({ name, size = 19 }: { name: OfficeGlyph; size?: number }) {
  return (
    <svg className="office-icon" aria-hidden="true" width={size} height={size} viewBox="0 0 24 24">
      <use href={'/fieldwork/office-icons.svg#' + name} />
    </svg>
  );
}
export { FieldworkWordmark as OfficeBrand } from '@fsm/ui/brand';
export function initials(label: string) {
  return label
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => Array.from(word)[0])
    .join('')
    .toLocaleUpperCase();
}
