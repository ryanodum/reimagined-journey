'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { isLaunchHrefEnabled } from '../../../packages/contracts/src/launch-scope.ts';
import { graph } from '../lib/staff';
import { useOffice } from './workspace/OfficeContext';
import { useWorkspace } from './WorkspaceContext';
import { useWebLocale } from './WebLocale';
import { Icon } from './ui';

type Setting = {
  title: string;
  detail: string;
  href: string;
  icon: Parameters<typeof Icon>[0]['name'];
  access?: 'admin' | 'terminal' | 'owner';
};
const groups: { title: string; settings: Setting[] }[] = [
  {
    title: 'Running the business',
    settings: [
      {
        title: 'Launch setup',
        detail: 'Review the 10-minute setup checklist for your workspace.',
        href: '/today/setup', icon: 'clipboard', access: 'admin',
      },
      {
        title: 'Team and permissions',
        detail: 'Invite your team and manage access.',
        href: '/settings/team',
        icon: 'users',
        access: 'admin',
      },
      {
        title: 'Prices and services',
        detail: 'Manage materials, labor and service assemblies.',
        href: '/pricebook',
        icon: 'work',
        access: 'admin',
      },
      {
        title: 'Payments', detail: 'Manage payment activation and accepted payment methods.',
        href: '/settings/payments', icon: 'form', access: 'admin',
      },
      {
        title: 'Crew phones and card readers',
        detail: 'Pair field devices and manage card readers.',
        href: '/settings/field-terminals',
        icon: 'form',
        access: 'terminal',
      },
      {
        title: 'Regional settings',
        detail: 'Set country, time zone, week start and display formats.',
        href: '/settings/regional', icon: 'calendar', access: 'admin',
      },
      {
        title: 'Schedule preferences',
        detail: 'Set the arrival window for timed visits.',
        href: '/schedule/preferences',
        icon: 'calendar',
        access: 'admin',
      },
    ],
  },
  {
    title: 'Your customers',
    settings: [
      {
        title: 'Google Reviews',
        detail: 'Add your Google Review link and automate post-job review requests.',
        href: '/marketing/retention', icon: 'users', access: 'admin',
      },
      {
        title: 'Email sending',
        detail: 'Set your reply-to address and transactional email sending.',
        href: '/settings/email-routing', icon: 'form', access: 'admin',
      },
      {
        title: 'Text messaging & 10DLC',
        detail: 'Set up your texting number, 10DLC registration and monthly SMS allowance.',
        href: '/settings/phone/routing', icon: 'form', access: 'admin',
      },
      {
        title: 'Booking forms',
        detail: 'Choose what customers can request or book.',
        href: '/forms',
        icon: 'clipboard',
        access: 'admin',
      },
      {
        title: 'Client reminders',
        detail: 'Manage reminders and rescheduling messages.',
        href: '/settings/reminders',
        icon: 'clock',
        access: 'admin',
      },
      {
        title: 'Client accounts',
        detail: 'Set up the customer portal and team profile photos.',
        href: '/settings/client-hub',
        icon: 'profile',
        access: 'admin',
      },
      {
        title: 'Custom fields',
        detail: 'Choose what your team records about a customer or job.',
        href: '/settings/custom-fields',
        icon: 'form',
        access: 'admin',
      },
    ],
  },
  {
    title: 'Money',
    settings: [
      {
        title: 'Subscription', detail: 'Change plans, billed seats and add-ons.', href: '/settings/subscription', icon: 'work', access: 'owner',
      },
      {
        title: 'Document settings',
        detail: 'Set the appearance and wording of quotes and invoices.',
        href: '/settings/documents',
        icon: 'form',
        access: 'admin',
      },
      {
        title: 'Invoices and sales tax',
        detail: 'Manage tax rates and groups.',
        href: '/settings/taxes',
        icon: 'clipboard',
        access: 'admin',
      },
      {
        title: 'Accounting and payroll',
        detail: 'Connect accounting software and review sync activity.',
        href: '/settings/accounting',
        icon: 'work',
        access: 'admin',
      },
    ],
  },
  {
    title: 'Your account',
    settings: [
      {
        title: 'Sign-in and security',
        detail: 'Manage sign-in and account recovery.',
        href: '/settings/security',
        icon: 'profile',
        access: 'admin',
      },
      {
        title: 'Language',
        detail: 'Choose the language for your workspace.',
        href: '/settings/language',
        icon: 'form',
      },
      {
        title: 'Your data',
        detail: 'Export your account records.',
        href: '/settings/exports',
        icon: 'clipboard',
        access: 'admin',
      },
      {
        title: 'Import customers & history',
        detail: 'Bring clients, pricebook, jobs and invoices from Jobber, Housecall Pro or CSV.',
        href: '/clients/tools', icon: 'users', access: 'admin',
      },
      {
        title: 'Invoice imports',
        detail: 'Import historical paid or open invoices from CSV.',
        href: '/settings/imports/invoices', icon: 'clipboard', access: 'admin',
      },
      {
        title: 'Deletion history',
        detail: 'Review the audit trail for deleted records.',
        href: '/settings/audit/deletions',
        icon: 'clock',
        access: 'admin',
      },
    ],
  },
];
export default function SettingsDirectory() {
  const { card } = useOffice();
  const { role, legacyModules } = useWorkspace(),
    { t } = useWebLocale(),
    [filter, search] = useState(''),
    [terminal, setTerminal] = useState(false);
  const admin = ['owner', 'admin'].includes(role);
  useEffect(() => {
    let active = true;
    if (admin && legacyModules)
      graph<{ terminalEnrollmentAccess: boolean }>('{terminalEnrollmentAccess}')
        .then((d) => {
          if (active) setTerminal(d.terminalEnrollmentAccess);
        })
        .catch(() => {
          if (active) setTerminal(false);
        });
    return () => {
      active = false;
    };
  }, [admin, legacyModules]);
  const needle = filter.toLocaleLowerCase().trim();
  const launchEnv = { FSM_ENABLE_LEGACY_MODULES: String(legacyModules) };
  const visible = groups
    .map((g) => ({
      ...g,
      settings: g.settings.filter(
        (x) =>
          isLaunchHrefEnabled(x.href, launchEnv) &&
          (x.href !== '/settings/security' || card?.tools.includes('accountSecurity')) &&
          (x.href !== '/settings/exports' || card?.tools.includes('workspaceExport')) &&
          (!x.access || (admin && (x.access !== 'terminal' || (legacyModules && terminal)) && (x.access !== 'owner' || role==='owner'))) &&
          [g.title, x.title, x.detail].some((text) => t(text).toLocaleLowerCase().includes(needle)),
      ),
    }))
    .filter((g) => g.settings.length);
  return (
    <section className="office-settings">
      <header className="office-heading">
        <h1>{t('Settings')}</h1>
        <label className="search">
          <Icon name="search" />
          <input
            type="search"
            aria-label={t('Find a setting')}
            placeholder={t('Find a setting')}
            value={filter}
            onChange={(e) => search(e.target.value)}
          />
        </label>
      </header>
      {visible.map((g) => (
        <section key={g.title} className="setting-group">
          <h2 className="fw-label">{t(g.title)}</h2>
          <div className="setting-grid">
            {g.settings.map((x) => (
              <Link key={x.href} href={x.href} className="setting-card fw-card">
                <span className="setting-icon">
                  <Icon name={x.icon} />
                </span>
                <strong>{t(x.title)}</strong>
                <span>{t(x.detail)}</span>
              </Link>
            ))}
          </div>
        </section>
      ))}
      {!visible.length && (
        <p className="empty" role="status">
          {t('No matching settings')}
        </p>
      )}
      <footer className="settings-help">
        <span>{t('Need help with your account?')}</span>
        <Link className="secondary" href="/support">
          {t('Ask for help')}
        </Link>
      </footer>
    </section>
  );
}
