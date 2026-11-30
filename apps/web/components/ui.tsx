import { type ReactNode } from 'react';
const paths = {
  calendar:'M3 5h18v16H3z M3 10h18 M8 3v5 M16 3v5 M7 14h3 M13 14h3',
  work:'M4 7h16v13H4z M8 7V4h8v3 M4 11c3 3 13 3 16 0 M10 12v3h4v-3',
  clock:'M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18 M12 6v6l4 2',
  users:
    'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M22 21v-2a4 4 0 0 0-3-3.87 M15 3.13a4 4 0 0 1 0 7.75 M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  form: 'M4 3h16v18H4z M7 8h2 M11 8h6 M7 13h2 M11 13h6',
  clipboard: 'M8 5H5v16h14V5h-3 M9 3h6v4H9z M8 12h8 M8 16h5',
  profile: 'M19 21v-2a5 5 0 0 0-5-5h-4a5 5 0 0 0-5 5v2 M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  logout: 'M9 3H4v18h5 M10 12h12 M17 7l5 5-5 5',
  plus: 'M12 5v14 M5 12h14',
  search: 'M20 20l-5-5 M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0',
  arrow: 'M4 12h15 M14 6l6 6-6 6',
  back: 'M20 12H5 M10 6l-6 6 6 6',
  pin: 'M12 22s8-7.5 8-13A8 8 0 0 0 4 9c0 5.5 8 13 8 13z M14.5 9A2.5 2.5 0 1 1 9.5 9a2.5 2.5 0 1 1 5 0',
};
export function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      aria-hidden="true"
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
export function Alert({ children }: { children: ReactNode }) {
  return children ? (
    <div className="alert" role="alert">
      {children}
    </div>
  ) : null;
}
export function Feedback({ children }: { children: ReactNode }) {
  return children ? (
    <div className="feedback" role="status">
      {children}
    </div>
  ) : null;
}
export function Monogram({ name }: { name: string }) {
  return (
    <span aria-hidden="true" className="monogram">
      {name
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((p) => p[0])
        .join('')
        .toUpperCase()}
    </span>
  );
}
