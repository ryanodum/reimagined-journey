const categories = ['Getting Started', 'Customers & Sales', 'Jobs & Field Mobile', 'Billing, Comms & Growth'] as const;

type SupportGuide = {
  category: (typeof categories)[number];
  readMinutes: 1 | 2 | 3;
  title: string;
  heading: string;
  summary: string;
  href: string;
  page: string;
  steps: readonly string[];
  tip: string;
};

export const supportGuides = {
  'getting-started': {
    category: categories[0],
    readMinutes: 2,
    title: 'Your first ten minutes',
    heading: 'Set up your service business',
    summary: 'Start with one service, one customer and one piece of work.',
    href: '/today/setup',
    page: 'Launch setup',
    steps: [
      'Open Launch setup and confirm your business name, time zone and currency.',
      'Add a customer and their service address. Add your most common service to the pricebook.',
      'Follow the payment, review link and accounting steps for the accounts you use.',
      'Sign in on your phone, then create a quote for the customer you added.',
    ],
    tip: 'Use yesterday’s service call as your example so the first quote has a real scope and price.',
  },
  'switching-imports': {
    category: categories[0],
    readMinutes: 3,
    title: 'Switch from another system',
    heading: 'Import your customer list',
    summary: 'Bring customers and service addresses over from a spreadsheet or your previous service app.',
    href: '/clients/tools',
    page: 'Client import tools',
    steps: [
      'Export customers from your old system as CSV. Keep the original file for reference.',
      'In Client tools, select the matching source or map the name, email, phone and address columns.',
      'Review the preview. Check one business with multiple properties and one residential customer.',
      'Submit the import. Correct rejected rows using the error report, then import those rows again.',
    ],
    tip: 'Keep postal codes and phone numbers as text when editing a CSV so leading zeros survive.',
  },
  'team-roles': {
    category: categories[0],
    readMinutes: 2,
    title: 'Invite your technicians',
    heading: 'Give each person the access they need',
    summary: 'Invite office staff and field technicians under their own sign-ins.',
    href: '/settings/team',
    page: 'Team settings',
    steps: [
      'Open Team settings and enter the employee’s work email.',
      'Choose a field role for a technician working assigned visits. Choose an office role for a dispatcher.',
      'Send the invitation and ask the employee to accept it on the device they use for work.',
      'Assign a visit and have the technician confirm the address and instructions on their schedule.',
    ],
    tip: 'When a technician leaves, deactivate their membership and reassign their upcoming visits.',
  },
  'account-security': {
    category: categories[0],
    readMinutes: 2,
    title: 'Secure your sign-in',
    heading: 'Protect the owner and office accounts',
    summary: 'Set up a second sign-in factor before putting customer and payment records into daily use.',
    href: '/settings/security',
    page: 'Account security',
    steps: [
      'Open Security settings and review the sign-in protections for your workspace.',
      'Open your authenticator settings and scan the enrollment code with your authenticator app.',
      'Enter the current code to verify enrollment. Store any recovery codes privately.',
      'Review active sessions and revoke access for a lost or retired device.',
    ],
    tip: 'Have each dispatcher enroll their own authenticator so account recovery works when someone is away.',
  },
  'clients': {
    category: categories[1],
    readMinutes: 2,
    title: 'Customer records',
    heading: 'Find and update a customer',
    summary: 'Keep service addresses, contacts and access instructions together for repeat visits.',
    href: '/clients',
    page: 'Client directory',
    steps: [
      'Search Clients by name or contact details. Include archived records if a previous customer is missing.',
      'Open the customer or choose Add client. Enter the billing contact and their preferred contact method.',
      'Add the service property and check the street address, unit and map pin.',
      'Record access instructions for the crew and confirm which property belongs on the next job.',
    ],
    tip: 'Keep the landlord’s billing contact separate from the tenant who opens the door.',
  },
  'pricebook': {
    category: categories[1],
    readMinutes: 2,
    title: 'Build a service pricebook',
    heading: 'Price a repeatable service',
    summary: 'Give the office and field crew the same prices for common repairs and maintenance.',
    href: '/pricebook',
    page: 'Pricebook',
    steps: [
      'Open Pricebook and add a service your shop sells often, such as a furnace tune-up.',
      'Write a customer-facing description that states what the service includes.',
      'Set the unit, selling price and applicable tax. Add common materials as separate items where needed.',
      'Add the item to a draft quote and check the quantity and customer total.',
    ],
    tip: 'Use distinct names for standard and after-hours callouts so the dispatcher can find the right rate.',
  },
  'quotes': {
    category: categories[1],
    readMinutes: 2,
    title: 'Quotes and proposals',
    heading: 'Prepare a proposal for approval',
    summary: 'Turn a site visit into a clear scope, price and approval request.',
    href: '/quotes',
    page: 'Quotes',
    steps: [
      'Create a draft for the customer and service property. Start from a template if the job is familiar.',
      'Add labor and materials from the pricebook. Mark upgrades, such as a higher-efficiency thermostat, as optional.',
      'Preview the selected total, deposit and customer-facing scope.',
      'Send to the approving contact. Convert the approved quote to a job when the customer accepts.',
    ],
    tip: 'Describe what the customer will receive for each option so they can compare two repair choices.',
  },
  'deposits': {
    category: categories[1],
    readMinutes: 2,
    title: 'Collect and apply deposits',
    heading: 'Take a deposit before ordering parts',
    summary: 'Request a deposit on replacement equipment and credit it toward the final bill.',
    href: '/billing',
    page: 'Billing',
    steps: [
      'Set the required deposit on the quote and preview the amount with the customer.',
      'After approval, confirm the deposit was collected. For an offline payment, open Customer deposit in Billing.',
      'Select the customer and enter the amount, method, date and receipt reference.',
      'Preview the final invoice and verify the deposit credit and remaining balance before issuing it.',
    ],
    tip: 'Check payment history before recording an offline receipt so the same deposit is applied once.',
  },
  'online-booking': {
    category: categories[1],
    readMinutes: 2,
    title: 'Online booking forms',
    heading: 'Collect useful requests from your website',
    summary: 'Let homeowners request work with enough detail for the office to schedule it.',
    href: '/forms',
    page: 'Booking forms',
    steps: [
      'Create a booking form and choose the services customers can request.',
      'Ask for the service address, contact details and the symptom or work requested.',
      'Publish the form, then copy its link to your website or customer email.',
      'Submit a sample request and review the details in Requests before assigning a visit.',
    ],
    tip: 'For plumbing calls, ask which fixture is affected so the tech can bring likely replacement parts.',
  },
  'client-hub': {
    category: categories[1],
    readMinutes: 1,
    title: 'Customer self-service',
    heading: 'Help a customer use the client hub',
    summary: 'Give the right contact access to quotes, invoices and payment information.',
    href: '/settings/client-hub',
    page: 'Client hub settings',
    steps: [
      'Review the client hub settings for your workspace.',
      'Open the customer record and verify the email address for the person approving work or paying invoices.',
      'Enable hub access for that contact and send the customer their sign-in link.',
      'Ask the customer to open their quote or invoice and confirm they see the correct service address.',
    ],
    tip: 'Give a property manager access through their own contact record so tenant and billing messages go to the right people.',
  },
  'schedule': {
    category: categories[2],
    readMinutes: 2,
    title: 'Daily dispatch',
    heading: 'Review and route a day of work',
    summary: 'Balance service calls, arrival windows and assignments before trucks leave.',
    href: '/schedule',
    page: 'Schedule',
    steps: [
      'Open Day view and choose the service date. Look for unassigned visits.',
      'Open each visit to check the service address, duration, arrival window and assigned technician.',
      'Use Map to check travel between stops and move flexible work around fixed appointments.',
      'Save changes and review the day sheet or the technician’s updated schedule.',
    ],
    tip: 'Leave room after a diagnostic call in case the customer approves a same-day repair.',
  },
  'recurring-jobs': {
    category: categories[2],
    readMinutes: 2,
    title: 'Schedule recurring jobs',
    heading: 'Set a regular service route',
    summary: 'Schedule repeat mowing, cleaning or preventive maintenance without recreating every visit.',
    href: '/jobs',
    page: 'Jobs',
    steps: [
      'Create a recurring job for the customer and service property.',
      'Set the first service date, frequency and visit duration.',
      'Assign the crew and include instructions that apply on every visit.',
      'Review the next visits on the schedule and adjust individual dates around closures or holidays.',
    ],
    tip: 'Use separate recurring jobs for properties with different frequencies or access instructions.',
  },
  'memberships': {
    category: categories[2],
    readMinutes: 2,
    title: 'Service memberships',
    heading: 'Set up a maintenance agreement',
    summary: 'Track the visits and benefits promised in a home-service plan.',
    href: '/memberships',
    page: 'Memberships',
    steps: [
      'Define a plan with its price, term and included services.',
      'Enroll the customer and verify the covered property and start date.',
      'Schedule the included maintenance visits and note any member pricing on the job.',
      'Check remaining benefits before booking an extra visit or renewing the agreement.',
    ],
    tip: 'For an HVAC plan, give the cooling and heating checks separate visit dates.',
  },
  'mobile-offline': {
    category: categories[2],
    readMinutes: 2,
    title: 'Fieldwork mobile and offline sync',
    heading: 'Take an assigned visit offline',
    summary: 'Use cached instructions, photos and checklists in basements and low-signal neighborhoods.',
    href: '/schedule',
    page: 'Assigned schedule',
    steps: [
      'Sign in to the Fieldwork mobile app while connected. Open Today to load your assigned visits.',
      'Open the visit to check the address, instructions and checklist before losing signal.',
      'Record notes, photos, time and completion against that visit while offline.',
      'Reconnect and open More → Sync and offline. Review any reassignment or schedule conflict before retrying.',
    ],
    tip: 'Check the sync queue before signing out or switching workspaces at the end of a shift.',
  },
  'job-costing-expenses': {
    category: categories[2],
    readMinutes: 2,
    title: 'Job costs and expenses',
    heading: 'Capture the true cost of a service call',
    summary: 'Put parts, receipts and technician time against the job that earned the revenue.',
    href: '/expenses',
    page: 'Expenses',
    steps: [
      'Open Expenses and select the job for the supply-house purchase.',
      'Record the vendor, date, amount and category. Attach the receipt.',
      'Check that technician time and installed materials were recorded on the same job.',
      'Review the job margin after invoicing and investigate unexpected cost differences.',
    ],
    tip: 'Split purchases for two jobs according to the receipt lines so one job does not absorb both costs.',
  },
  'timesheets-payroll': {
    category: categories[2],
    readMinutes: 2,
    title: 'Timesheets and payroll',
    heading: 'Approve the week’s field time',
    summary: 'Review job time and resolve missed clock-outs before payroll.',
    href: '/workforce',
    page: 'Workforce',
    steps: [
      'Ask each tech to start and stop their timer on the assigned visit.',
      'Open Workforce and review entries for the pay period.',
      'Check open timers, overlaps and missing job assignments with the technician.',
      'Approve corrected entries, then export or sync the approved period for payroll.',
    ],
    tip: 'Review Friday’s last service call before the crew leaves to catch timers that are still running.',
  },
  'billing': {
    category: categories[3],
    readMinutes: 2,
    title: 'Job and invoice billing',
    heading: 'Invoice a completed service call',
    summary: 'Bill for the finished job, apply its deposit and collect the outstanding balance.',
    href: '/billing',
    page: 'Billing',
    steps: [
      'Open Billing and create an invoice from the completed job. Check labor, parts and tax.',
      'Review any collected deposit and confirm the amount due in the invoice preview.',
      'Choose the due date and accepted payment methods, then issue the invoice to the billing contact.',
      'For recurring service, confirm the customer authorized autopay on their saved method. Check the payment receipt on each billing date.',
    ],
    tip: 'On a water-heater replacement, compare the final balance with the approved quote and deposit receipt before sending it.',
  },
  'stripe-connect': {
    category: categories[3],
    readMinutes: 2,
    title: 'Connect Stripe payments',
    heading: 'Accept payments for your service business',
    summary: 'Connect the shop’s payout account and verify readiness before sending a payment link.',
    href: '/settings/payments',
    page: 'Payment settings',
    steps: [
      'Sign in as the owner and open Payments settings.',
      'Choose Connect with Stripe and complete the business and bank details in Stripe.',
      'Return to Fieldwork and check the connection status. Resume setup if Stripe requests more details.',
      'Once active, enable card payment on an invoice and preview the customer’s amount due.',
    ],
    tip: 'Use the legal business name and bank details from your shop’s records to avoid verification delays.',
  },
  'quickbooks-sync': {
    category: categories[3],
    readMinutes: 2,
    title: 'QuickBooks Online sync',
    heading: 'Connect the correct QuickBooks company',
    summary: 'Map your service business and check one invoice before relying on the accounting sync.',
    href: '/settings/accounting',
    page: 'Accounting settings',
    steps: [
      'Open Accounting settings and choose QuickBooks Online.',
      'Authorize the connection in Intuit and confirm the company you selected.',
      'Review account, service item and tax mappings with the person who keeps your books.',
      'Check the sync result for one issued invoice. Correct any mapping error before retrying.',
    ],
    tip: 'Match an invoice by customer, invoice number and amount when verifying your first sync.',
  },
  'email-sms-10dlc': {
    category: categories[3],
    readMinutes: 3,
    title: 'Email and text message setup',
    heading: 'Set up email replies and a verified SMS number',
    summary: 'Send service notices from the shop and complete the registration needed for US business texts.',
    href: '/settings/phone/routing',
    page: 'Phone routing settings',
    steps: [
      'In Settings → Email routing, set the sender name and the inbox that receives customer replies.',
      'Open Phone routing and choose a local or toll-free business number.',
      'For a US local number, submit the A2P 10DLC registration with business details and the customer opt-in process.',
      'Wait for verified status before enabling text notices. Check that the recipient has agreed to texts.',
    ],
    tip: 'Use the same opt-in wording in your booking form and registration so customers know what messages to expect.',
  },
  'google-reviews': {
    category: categories[3],
    readMinutes: 1,
    title: 'Google review requests',
    heading: 'Ask for a review after a job',
    summary: 'Send satisfied or dissatisfied customers the same invitation to review their experience.',
    href: '/marketing/retention?tab=reviews',
    page: 'Review requests',
    steps: [
      'Open your Business Profile in Google Search or Maps and choose Ask for reviews or Get more reviews.',
      'Copy the review link and paste it into Review requests with your business name.',
      'Save the link and enable the post-job email rule for your listing.',
      'Close a completed job with an eligible customer contact. Repeat customers receive at most one initial ask in six months.',
    ],
    tip: 'Copy the link for the branch that performed the work and check the business name before saving.',
  },
  'reports': {
    category: categories[3],
    readMinutes: 2,
    title: 'Weekly shop reports',
    heading: 'Review a week of service work',
    summary: 'Check revenue, receivables and job results before planning next week.',
    href: '/reports',
    page: 'Reports',
    steps: [
      'Open Reports and select the week your crew worked.',
      'Review invoiced revenue and collections separately. Open overdue invoices for follow-up.',
      'Inspect jobs with low margins and check their labor, materials and expense records.',
      'Compare the next week’s scheduled visits against available crew time before adding more calls.',
    ],
    tip: 'Use the same date range each week so a holiday or a late payment is easier to spot.',
  },
} as const satisfies Record<string, SupportGuide>;

export type SupportTopic = keyof typeof supportGuides;
const spanishCategories = {
  'Getting Started': 'Primeros pasos',
  'Customers & Sales': 'Clientes y ventas',
  'Jobs & Field Mobile': 'Trabajos y móvil en campo',
  'Billing, Comms & Growth': 'Facturación, mensajes y crecimiento',
} as const satisfies Record<SupportGuide['category'], string>;

const spanishGuides = {
  'getting-started': {
    title: 'Tus primeros diez minutos',
    heading: 'Configura tu empresa de servicios a domicilio',
    summary: 'Empieza con un servicio, un cliente y un trabajo concreto.',
    page: 'Configuración inicial',
    steps: [
      'Abre la configuración inicial y confirma el nombre de la empresa, la zona horaria y la moneda.',
      'Añade un cliente con la dirección donde se prestará el servicio. Agrega tu servicio más habitual al catálogo de precios.',
      'Sigue los pasos de configuración de pagos, enlace de reseñas y contabilidad para las cuentas que uses.',
      'Inicia sesión desde tu teléfono y prepara un presupuesto para el cliente que acabas de añadir.',
    ],
    tip: 'Toma como ejemplo una visita de ayer para que el primer presupuesto refleje el trabajo realizado y su precio real.',
  },
  'switching-imports': {
    title: 'Cómo cambiar de sistema',
    heading: 'Importa tu lista de clientes',
    summary: 'Importa los clientes y sus direcciones de servicio desde un archivo CSV de tu hoja de cálculo o de la aplicación que usabas antes.',
    page: 'Herramientas de importación de clientes',
    steps: [
      'Exporta los clientes de tu sistema anterior a un archivo CSV. Guarda el original para poder consultarlo.',
      'En Herramientas de clientes, elige el sistema de origen o indica qué columnas contienen el nombre, el correo electrónico, el teléfono y la dirección.',
      'Revisa la vista previa. Comprueba los datos de una empresa con varias propiedades y los de un cliente residencial.',
      'Inicia la importación. Usa el informe de errores para corregir las filas rechazadas y vuelve a importar solo esas filas.',
    ],
    tip: 'Al editar un CSV, usa el formato de texto para los códigos postales y los teléfonos. Así conservarás los ceros iniciales.',
  },
  'team-roles': {
    title: 'Invita a tus técnicos',
    heading: 'Da a cada persona el acceso que necesita',
    summary: 'Invita al personal de oficina y a los técnicos de campo para que cada uno use su propia cuenta.',
    page: 'Configuración del equipo',
    steps: [
      'Abre la configuración del equipo e introduce el correo de trabajo de la persona que quieres invitar.',
      'Elige un rol de campo para quien atienda las visitas asignadas y un rol de oficina para quien coordine las rutas.',
      'Envía la invitación y pide que la acepten desde el dispositivo que usan para trabajar.',
      'Asigna una visita y pide al técnico que confirme la dirección y las instrucciones en su agenda.',
    ],
    tip: 'Cuando un técnico deje la empresa, desactiva su acceso al equipo y reasigna sus próximas visitas.',
  },
  'account-security': {
    title: 'Protege el acceso a tu cuenta',
    heading: 'Protege las cuentas del titular y del personal de oficina',
    summary: 'Configura un segundo factor de autenticación antes de empezar a trabajar a diario con los datos de clientes y pagos.',
    page: 'Seguridad de la cuenta',
    steps: [
      'Abre la configuración de seguridad y revisa las medidas que protegen el acceso a tu espacio de trabajo.',
      'Abre la configuración de autenticación y escanea el código de registro con tu aplicación de autenticación.',
      'Introduce el código vigente para confirmar el registro. Guarda los códigos de recuperación en un lugar seguro.',
      'Revisa las sesiones activas y revoca el acceso de cualquier dispositivo que se haya perdido o dejado de usar.',
    ],
    tip: 'Pide a cada coordinador que configure su propio autenticador para que se pueda recuperar el acceso aunque alguien esté ausente.',
  },
  clients: {
    title: 'Fichas de clientes',
    heading: 'Busca un cliente y actualiza sus datos',
    summary: 'Guarda en un mismo sitio las direcciones de servicio, los contactos y las instrucciones de acceso para futuras visitas.',
    page: 'Directorio de clientes',
    steps: [
      'En Clientes, busca por nombre o datos de contacto. Si no encuentras a un cliente anterior, incluye las fichas archivadas.',
      'Abre la ficha del cliente o elige Añadir cliente. Indica quién recibe las facturas y por qué medio prefiere que le contacten.',
      'Añade la propiedad donde se prestará el servicio. Comprueba la calle, el número de unidad y su ubicación en el mapa.',
      'Anota cómo debe acceder la cuadrilla y confirma en qué propiedad se hará el próximo trabajo.',
    ],
    tip: 'Registra por separado al propietario que recibe las facturas y al inquilino que abrirá la puerta.',
  },
  pricebook: {
    title: 'Crea tu catálogo de precios de servicios',
    heading: 'Pon precio a un servicio habitual',
    summary: 'Asegúrate de que la oficina y la cuadrilla usen los mismos precios para las reparaciones y el mantenimiento habituales.',
    page: 'Catálogo de precios',
    steps: [
      'Abre el catálogo de precios y añade un servicio que ofrezcas a menudo, como la puesta a punto de un equipo de calefacción.',
      'Escribe una descripción que explique al cliente qué incluye el servicio.',
      'Indica la unidad de cobro, el precio de venta y el impuesto aplicable. Añade los materiales habituales como partidas separadas cuando corresponda.',
      'Añade la partida a un borrador de presupuesto y comprueba la cantidad y el total que verá el cliente.',
    ],
    tip: 'Usa nombres distintos para las visitas en horario normal y fuera de horario. Así la oficina encontrará la tarifa correcta.',
  },
  quotes: {
    title: 'Presupuestos y propuestas',
    heading: 'Prepara una propuesta para que el cliente la apruebe',
    summary: 'Después de la visita, detalla el trabajo previsto y su precio para que el cliente pueda aprobarlo.',
    page: 'Presupuestos',
    steps: [
      'Crea un borrador para el cliente y la propiedad donde se hará el trabajo. Si es un trabajo habitual, puedes partir de una plantilla.',
      'Añade la mano de obra y los materiales desde el catálogo de precios. Marca como opcionales las mejoras, como un termostato de mayor eficiencia.',
      'Comprueba en la vista previa el total de las opciones elegidas, el anticipo y la descripción del trabajo que verá el cliente.',
      'Envía la propuesta a la persona que autoriza el trabajo. Cuando la acepte, convierte el presupuesto aprobado en una orden de trabajo.',
    ],
    tip: 'Explica qué incluye cada opción de reparación para que el cliente pueda compararlas.',
  },
  deposits: {
    title: 'Cobro y aplicación de anticipos',
    heading: 'Cobra un anticipo antes de pedir las piezas',
    summary: 'Pide un anticipo para el equipo de reemplazo y descuéntalo de la factura final.',
    page: 'Facturación',
    steps: [
      'Indica en el presupuesto el anticipo requerido y revisa el importe con el cliente en la vista previa.',
      'Una vez aprobado el presupuesto, confirma que se cobró el anticipo. Si recibiste el pago por fuera de la plataforma, abre Anticipo del cliente en Facturación.',
      'Selecciona al cliente e indica el importe, el método de pago, la fecha y la referencia del recibo.',
      'Antes de emitir la factura final, comprueba en la vista previa el anticipo descontado y el saldo pendiente.',
    ],
    tip: 'Consulta el historial de pagos antes de registrar un cobro externo para evitar descontar dos veces el mismo anticipo.',
  },
  'online-booking': {
    title: 'Formularios de reserva en línea',
    heading: 'Recibe solicitudes con los datos que necesita la oficina',
    summary: 'Permite que los propietarios soliciten servicios desde tu sitio web y den los detalles necesarios para programar la visita.',
    page: 'Formularios de reserva',
    steps: [
      'Crea un formulario de reserva y elige los servicios que pueden solicitar los clientes.',
      'Pide la dirección de servicio, los datos de contacto y una descripción del problema o del trabajo solicitado.',
      'Publica el formulario y copia su enlace en tu sitio web o en un correo para el cliente.',
      'Envía una solicitud de prueba y revisa sus datos en Solicitudes antes de asignar una visita.',
    ],
    tip: 'En un servicio de plomería, pregunta si el problema está en el grifo, el inodoro u otro aparato. Así el técnico podrá llevar los repuestos adecuados.',
  },
  'client-hub': {
    title: 'Autoservicio para clientes',
    heading: 'Ayuda a tu cliente a usar el portal',
    summary: 'Da acceso a los presupuestos, las facturas y los datos de pago a la persona que se encarga de ellos.',
    page: 'Ajustes del portal del cliente',
    steps: [
      'Revisa los ajustes del portal del cliente en tu espacio de trabajo.',
      'Abre la ficha del cliente y confirma el correo de la persona que aprueba los trabajos o paga las facturas.',
      'Habilita el acceso al portal para ese contacto y envíale su enlace de inicio de sesión.',
      'Pídele que abra su presupuesto o factura y compruebe que figure la dirección de servicio correcta.',
    ],
    tip: 'Da acceso al administrador de la propiedad desde su propia ficha de contacto para que los avisos al inquilino y los de facturación lleguen a quien corresponda.',
  },
  schedule: {
    title: 'Coordinación diaria de visitas',
    heading: 'Revisa las visitas del día y organiza las rutas',
    summary: 'Coordina las visitas, los horarios de llegada y las asignaciones antes de que salgan los vehículos.',
    page: 'Calendario',
    steps: [
      'Abre la vista diaria y elige la fecha de servicio. Busca las visitas pendientes de asignar.',
      'Abre cada visita y comprueba la dirección, la duración, el intervalo de llegada y el técnico asignado.',
      'Consulta en el mapa los trayectos entre paradas y acomoda las visitas flexibles alrededor de las citas con horario fijo.',
      'Guarda los cambios y revisa la hoja de ruta del día o la agenda actualizada del técnico.',
    ],
    tip: 'Deja tiempo libre después de una visita de diagnóstico por si el cliente autoriza la reparación ese mismo día.',
  },
  'recurring-jobs': {
    title: 'Programa trabajos recurrentes',
    heading: 'Organiza una ruta de servicio periódica',
    summary: 'Programa servicios periódicos de jardinería, limpieza o mantenimiento preventivo sin tener que crear cada visita por separado.',
    page: 'Trabajos',
    steps: [
      'Crea una orden de trabajo recurrente para el cliente y la propiedad donde se prestará el servicio.',
      'Indica la fecha de la primera visita, la frecuencia y la duración de cada visita.',
      'Asigna la cuadrilla e incluye las instrucciones que deberá seguir en todas las visitas.',
      'Revisa las próximas visitas en la agenda y cambia las fechas que coincidan con cierres o días festivos.',
    ],
    tip: 'Crea órdenes recurrentes separadas para propiedades que tengan distintas frecuencias de servicio o instrucciones de acceso.',
  },
  memberships: {
    title: 'Membresías de servicio',
    heading: 'Configura un contrato de mantenimiento',
    summary: 'Lleva el control de las visitas y los beneficios incluidos en un plan de servicios a domicilio.',
    page: 'Membresías',
    steps: [
      'Define el precio del plan, su vigencia y los servicios incluidos.',
      'Inscribe al cliente y comprueba la propiedad cubierta y la fecha de inicio.',
      'Programa las visitas de mantenimiento incluidas y anota en la orden de trabajo las tarifas especiales para miembros.',
      'Consulta qué beneficios quedan disponibles antes de programar una visita adicional o renovar el contrato.',
    ],
    tip: 'En un plan de climatización (HVAC), programa la revisión del aire acondicionado y la de la calefacción en fechas distintas.',
  },
  'mobile-offline': {
    title: 'Fieldwork en el móvil: modo sin conexión y sincronización',
    heading: 'Atiende una visita asignada sin conexión',
    summary: 'Usa las instrucciones, fotos y listas de verificación guardadas en el móvil cuando trabajes en sótanos o zonas con poca señal.',
    page: 'Agenda de visitas asignadas',
    steps: [
      'Cuando tengas conexión, inicia sesión en la aplicación móvil de Fieldwork y abre Hoy para cargar tus visitas asignadas.',
      'Antes de perder la señal, abre la visita y revisa la dirección, las instrucciones y la lista de verificación.',
      'En modo sin conexión, anota el tiempo trabajado, añade notas y fotos y marca la visita como terminada cuando corresponda.',
      'Cuando recuperes la conexión, abre Más y selecciona Sincronización y conexión. Revisa si la visita se reasignó o cambió de horario antes de volver a sincronizar.',
    ],
    tip: 'Al terminar el turno, revisa la cola de sincronización antes de cerrar sesión o cambiar de espacio de trabajo.',
  },
  'job-costing-expenses': {
    title: 'Costos y gastos por trabajo',
    heading: 'Calcula el costo real de una visita de servicio',
    summary: 'Asigna las piezas, los recibos y las horas del técnico al trabajo que generó el ingreso.',
    page: 'Gastos',
    steps: [
      'Abre Gastos y selecciona el trabajo para el que compraste los materiales en la tienda de suministros.',
      'Registra el proveedor, la fecha, el importe y la categoría del gasto. Adjunta el recibo.',
      'Comprueba que las horas del técnico y los materiales instalados estén registrados en la misma orden de trabajo.',
      'Después de facturar, revisa el margen del trabajo e investiga cualquier diferencia de costo inesperada.',
    ],
    tip: 'Si compras materiales para dos trabajos, reparte las partidas del recibo entre ambos. Por ejemplo, carga el cable y los conectores al trabajo de electricidad donde se usaron.',
  },
  'timesheets-payroll': {
    title: 'Registro de horas y nómina',
    heading: 'Aprueba las horas de campo de la semana',
    summary: 'Revisa las horas de cada trabajo y corrige los registros sin hora de salida antes de preparar la nómina.',
    page: 'Personal',
    steps: [
      'Pide a cada técnico que inicie y detenga el registro de tiempo desde la visita que tiene asignada.',
      'Abre Personal y revisa los registros del período de pago.',
      'Comprueba con el técnico si hay registros abiertos, horarios superpuestos u horas sin trabajo asignado.',
      'Aprueba los registros corregidos y exporta o sincroniza las horas aprobadas del período para preparar la nómina.',
    ],
    tip: 'Revisa la última visita del viernes antes de que se vaya la cuadrilla para detectar registros de tiempo que sigan abiertos.',
  },
  billing: {
    title: 'Facturación de trabajos',
    heading: 'Factura una visita de servicio terminada',
    summary: 'Factura el trabajo realizado, descuenta el anticipo y cobra el saldo pendiente.',
    page: 'Facturación',
    steps: [
      'Abre Facturación y crea una factura a partir del trabajo terminado. Revisa la mano de obra, las piezas y los impuestos.',
      'Comprueba los anticipos cobrados y confirma el importe pendiente en la vista previa de la factura.',
      'Elige la fecha de vencimiento y los métodos de pago aceptados. Luego emite la factura y envíala al contacto de facturación.',
      'Para un servicio recurrente, comprueba que el cliente haya autorizado los cobros automáticos con el método de pago guardado. Revisa el recibo en cada fecha de cobro.',
    ],
    tip: 'Al facturar el reemplazo de un calentador de agua, compara el saldo final con el presupuesto aprobado y el recibo del anticipo antes de enviar la factura.',
  },
  'stripe-connect': {
    title: 'Configura los pagos con Stripe Connect',
    heading: 'Acepta pagos por tus servicios',
    summary: 'Vincula la cuenta bancaria donde recibirás los fondos y comprueba que esté activa antes de enviar un enlace de pago.',
    page: 'Configuración de pagos',
    steps: [
      'Inicia sesión como titular de la empresa y abre la configuración de pagos.',
      'Selecciona Conectar con Stripe y completa en Stripe los datos de la empresa y de su cuenta bancaria.',
      'Vuelve a Fieldwork y comprueba el estado de la conexión. Si Stripe pide más datos, retoma la configuración.',
      'Una vez activa la conexión, habilita el pago con tarjeta en una factura y comprueba en la vista previa cuánto deberá pagar el cliente.',
    ],
    tip: 'Usa el nombre legal de la empresa y los datos bancarios que figuran en sus documentos para evitar demoras en la verificación.',
  },
  'quickbooks-sync': {
    title: 'Sincronización con QuickBooks Online',
    heading: 'Conecta la empresa correcta en QuickBooks',
    summary: 'Configura las correspondencias contables de tu empresa y verifica una factura antes de usar la sincronización a diario.',
    page: 'Configuración de contabilidad',
    steps: [
      'Abre la configuración de contabilidad y elige QuickBooks Online.',
      'Autoriza la conexión en Intuit y confirma que seleccionaste la empresa correcta.',
      'Revisa con la persona que lleva la contabilidad cómo se corresponden las cuentas, los servicios y los impuestos de ambos sistemas.',
      'Comprueba el resultado de la sincronización de una factura emitida. Si hay una correspondencia incorrecta, corrígela antes de volver a intentarlo.',
    ],
    tip: 'Al verificar la primera sincronización, busca la misma factura en ambos sistemas y compara el cliente, el número de factura y el importe.',
  },
  'email-sms-10dlc': {
    title: 'Configuración del correo y los mensajes de texto',
    heading: 'Configura las respuestas por correo y verifica tu número para SMS',
    summary: 'Envía avisos de servicio desde tu empresa y completa el registro necesario para enviar mensajes de texto comerciales en Estados Unidos.',
    page: 'Configuración de enrutamiento telefónico',
    steps: [
      'En Configuración, abre Enrutamiento de correo. Indica el nombre del remitente y el buzón que recibirá las respuestas de los clientes.',
      'Abre Enrutamiento telefónico y elige un número comercial local o uno sin costo para quien llama.',
      'Si el número es local de Estados Unidos, envía el registro A2P 10DLC con los datos de la empresa y explica cómo obtienes el consentimiento de los clientes.',
      'Espera a que el número aparezca como verificado antes de activar los avisos por SMS. Confirma que el destinatario haya aceptado recibir mensajes de texto.',
    ],
    tip: 'Usa el mismo texto de consentimiento en el formulario de reserva y en el registro para que el cliente sepa qué mensajes recibirá.',
  },
  'google-reviews': {
    title: 'Solicitudes de reseñas en Google',
    heading: 'Pide una reseña después de terminar el trabajo',
    summary: 'Envía la misma invitación a todos los clientes, estén satisfechos o no, para que compartan su experiencia.',
    page: 'Solicitudes de reseñas',
    steps: [
      'Abre tu Perfil de Empresa en la Búsqueda de Google o en Google Maps y selecciona la opción para solicitar o conseguir más reseñas.',
      'Copia el enlace de reseñas, pégalo en Solicitudes de reseñas e indica el nombre de la empresa.',
      'Guarda el enlace y activa para esa sucursal la regla que envía un correo cuando termina el trabajo.',
      'Cierra un trabajo terminado que tenga un contacto habilitado para recibir la invitación. Los clientes habituales reciben como máximo una solicitud inicial cada seis meses.',
    ],
    tip: 'Copia el enlace de la sucursal que realizó el trabajo y comprueba el nombre de la empresa antes de guardarlo.',
  },
  reports: {
    title: 'Informes semanales de la empresa',
    heading: 'Revisa los trabajos de la semana',
    summary: 'Comprueba los ingresos, las cuentas por cobrar y los resultados de los trabajos antes de planificar la próxima semana.',
    page: 'Informes',
    steps: [
      'Abre Informes y selecciona la semana en la que trabajó la cuadrilla.',
      'Revisa por separado los importes facturados y los cobrados. Abre las facturas vencidas para dar seguimiento al cobro.',
      'Revisa los trabajos con poco margen y comprueba la mano de obra, los materiales y los gastos registrados.',
      'Compara las visitas programadas para la próxima semana con las horas disponibles de la cuadrilla antes de añadir más servicios.',
    ],
    tip: 'Usa el mismo intervalo de fechas cada semana para que sea más fácil detectar el efecto de un día festivo o de un pago atrasado.',
  },
} satisfies Record<SupportTopic, Omit<SupportGuide, 'category' | 'readMinutes' | 'href'>>;

export type LocalizedSupportGuide = Omit<SupportGuide, 'category'> & {
  category: SupportGuide['category'] | (typeof spanishCategories)[SupportGuide['category']];
};

export function isSupportTopic(topic: string): topic is SupportTopic {
  return Object.hasOwn(supportGuides, topic);
}

const isSpanish = (locale?: string | null) => /^es(?:-|$)/i.test(locale ?? '');

export function localizeSupportGuide(topic: SupportTopic, locale?: string | null): LocalizedSupportGuide;
export function localizeSupportGuide(topic: string, locale?: string | null): LocalizedSupportGuide | null;
export function localizeSupportGuide(topic: string, locale?: string | null): LocalizedSupportGuide | null {
  if (!isSupportTopic(topic)) return null;
  const guide = supportGuides[topic];
  return isSpanish(locale)
    ? { ...guide, ...spanishGuides[topic], category: spanishCategories[guide.category] }
    : guide;
}

const topics = Object.keys(supportGuides) as SupportTopic[];
export type SupportGuideEntry = Pick<LocalizedSupportGuide, 'category' | 'readMinutes' | 'title' | 'summary' | 'href'> & {
  topic: SupportTopic;
  page?: string;
};

function indexEntry(topic: SupportTopic, guide: LocalizedSupportGuide): SupportGuideEntry {
  return {
    topic, category: guide.category, readMinutes: guide.readMinutes, title: guide.title,
    summary: guide.summary, href: '/help/' + topic,
  };
}

export const supportGuideIndex = topics.map(topic => indexEntry(topic, supportGuides[topic]));

export function listSupportGuides(locale?: string | null): SupportGuideEntry[] {
  // Existing English Answers responses have no action label in the directory.
  if (!isSpanish(locale)) return supportGuideIndex;
  return topics.map(topic => {
    const guide = localizeSupportGuide(topic, locale);
    return { ...indexEntry(topic, guide), page: guide.page };
  });
}
