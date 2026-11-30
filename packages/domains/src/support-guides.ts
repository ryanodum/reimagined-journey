export const supportGuides = {
  clients: {
    title: 'Customer records',
    heading: 'Find and update a customer',
    href: '/clients',
    page: 'Client directory',
    steps: [
      'Open Clients. Use Search clients to narrow the current directory by name or contact details. Select Archived when looking for an archived record.',
      'Open the customer to inspect contact methods and service properties. Use Edit client to change the account name or contact fields, then save.',
      'Use Add property to record a service address. Check the map pin before saving when an address serves more than one building.',
      'To add a new account, select Add client, choose person or company, enter the customer and contact details, then select Create client.',
    ],
  },
  schedule: {
    title: 'Daily dispatch',
    heading: 'Review and route a day of work',
    href: '/schedule',
    page: 'Schedule',
    steps: [
      'Open Schedule and select Day. Choose the service date to display timed and anytime assignments.',
      'Open an item to check the service property, assignee and arrival window. After a time or assignment change, save and verify the item appears in its new slot.',
      'Switch to Map to locate visits. For an eligible route, open Plan routes and choose the worker and dates. Mark a first or last stop when required, then select Optimize route.',
      'Choose the day and crew in the calendar export controls to print a day sheet with the records you can see.',
    ],
  },
  quotes: {
    title: 'Quotes and proposals',
    heading: 'Prepare a proposal for approval',
    href: '/quotes',
    page: 'Quotes',
    steps: [
      'Open Quotes and create a draft for a customer and service property. Select a template to reuse lines and proposal sections.',
      'Enter quantities and customer prices for each line. Mark a customer choice as optional and check whether it is selected by default.',
      'Preview the proposal, including totals, text sections and any required deposit. Confirm that customer-facing descriptions and images are correct.',
      'Choose the verified recipient and delivery method. Monitor the quote response before converting the approved proposal to a job.',
    ],
  },
  billing: {
    title: 'Job and invoice billing',
    heading: 'Issue a progress installment',
    href: '/billing',
    page: 'Billing',
    steps: [
      'Open Billing, choose Progress billing, and select the one-off job whose scope has been agreed.',
      'If the customer has paid a deposit, enter the amount and its receipt reference under Record a collected deposit. Confirm the receipt appears before creating the schedule.',
      'Set the installments under Create a payment schedule and choose any collected deposit to apply. Verify the schedule total against the approved job scope.',
      'Select Issue installment for the due stage. Review the invoice balance and applied deposit. To record a scope revision, enter its pre-tax change and business reason.',
    ],
  },
} as const;
export type SupportTopic = keyof typeof supportGuides;
