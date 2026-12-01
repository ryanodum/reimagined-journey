import office from './es-office.json';
import operations from './es-operations.json';
import shell from './es-workspace-shell.json';
/** Translate application labels only. Customer, job and custom field content retain the author's language. */
export const spanish: Readonly<Record<string,string>> = {
  ...operations,
  ...office,
  ...shell,
  'Analyze latest 40 loaded records':'Analizar los últimos 40 registros cargados','Analyze visible records':'Analizar registros visibles','List insights':'Análisis de la lista','Summarize the selected records and suggest a next action.':'Resume los registros seleccionados y sugiere la siguiente acción.',
  'Workspace navigation':'Navegación del espacio de trabajo','Workspace':'Espacio de trabajo','Customers':'Clientes','Clients':'Clientes','Requests':'Solicitudes',
  'Quotes':'Presupuestos','Schedule':'Calendario','Expenses':'Gastos','Account activity':'Actividad de la cuenta','Billing':'Facturación','Reports':'Informes',
  'Switch workspace':'Cambiar de espacio de trabajo','Assistant':'Asistente','App Marketplace':'Tienda de aplicaciones','Developer applications':'Aplicaciones de desarrolladores',
  'Support and onboarding':'Ayuda y primeros pasos','Account security':'Seguridad de la cuenta','Website':'Sitio web','Receptionist':'Recepcionista',
  'Communications':'Comunicaciones','Message center':'Centro de mensajes','Marketing':'Marketing','Automations':'Automatizaciones','Jobs':'Trabajos',
  'Field records':'Registros de campo','Workforce':'Personal','Sales pipeline':'Oportunidades de venta','Booking forms':'Formularios de reserva','Team invitations':'Invitaciones al equipo',
  'Custom fields':'Campos personalizados','Data exports':'Exportación de datos','Client Hub settings':'Ajustes del portal del cliente','Invoice imports':'Importación de facturas',
  'Field terminals':'Terminales de campo','Accounting connections':'Conexiones contables','Document settings':'Ajustes de documentos','Settings':'Ajustes','Intake':'Recepción de solicitudes',
  'Sign out':'Cerrar sesión','Owner':'Propietario','Admin':'Administrador','Manager':'Gerente','Crew lead':'Jefe de equipo','Senior field crew':'Técnico sénior de campo','Field crew':'Técnico de campo',
  'Language':'Idioma','Workspace language':'Idioma del espacio de trabajo','Language for your account':'Idioma de tu cuenta','Save language':'Guardar idioma','Language saved.':'Idioma guardado.',
  'Client directory':'Directorio de clientes','Manage customers, leads and their service properties.':'Gestiona clientes, clientes potenciales y sus lugares de servicio.',
  'Add client':'Añadir cliente','Data tools':'Herramientas de datos','Search clients':'Buscar clientes','Client visibility':'Visibilidad de los clientes',
  'Current':'Actuales','Archived':'Archivados','Retry':'Reintentar','Client':'Cliente','Kind':'Tipo','Lifecycle':'Etapa','Person':'Persona','Company':'Empresa','Business':'Empresa',
  'Lead':'Cliente potencial','Open':'Abrir','Loading clients…':'Cargando clientes…','No matching clients':'No se encontraron clientes',
  'No archived clients':'No hay clientes archivados','No clients yet':'Aún no hay clientes','Try another name or contact detail.':'Prueba con otro nombre o dato de contacto.',
  'Archived records will appear here.':'Los registros archivados aparecerán aquí.','Add a client to start a record.':'Añade un cliente para crear un registro.','Load more clients':'Cargar más clientes',
  'Import jobs':'Importar trabajos','Service rounds':'Rondas de servicio','New job':'Nuevo trabajo','Search jobs':'Buscar trabajos','Job number, title or customer':'Número de trabajo, título o cliente',
  'Queue':'Lista','All jobs':'Todos los trabajos','Active':'Activos','Action required':'Requieren atención','Requires invoicing':'Pendientes de facturar','Late':'Atrasados','Ending soon':'Próximos a finalizar',
  'Closed':'Cerrados','One off':'Puntual','As needed':'Según necesidad','Recurring':'Recurrente','Draft':'Borrador','Unscheduled':'Sin programar','Scheduled':'Programado','Completed':'Completado',
  'Loading jobs…':'Cargando trabajos…','No jobs match this view.':'No hay trabajos que coincidan con esta vista.','Previous':'Anterior','Next':'Siguiente',
  'Default visit arrival window':'Intervalo de llegada predeterminado','Window in minutes':'Intervalo en minutos','Exact start time':'Hora de inicio exacta',
  'Timed visits use this range unless the job has its own arrival window. Leave it blank to show the start time.':'Las visitas con horario usan este intervalo salvo que el trabajo tenga uno propio. Deja el campo vacío para mostrar la hora de inicio.',
  'Save default':'Guardar intervalo','Default updated.':'Intervalo actualizado.',
  'Connection interrupted. Check your connection and try again.':'Conexión interrumpida. Comprueba tu conexión e inténtalo de nuevo.',
  'Your session expired. Sign in again.':'La sesión ha caducado. Vuelve a iniciar sesión.',
  'The action could not be completed.':'No se pudo completar la acción.',
  'Your role does not have access to this action.':'Tu función no tiene acceso a esta acción.',
  'No result returned. Please try again.':'No se obtuvo ningún resultado. Inténtalo de nuevo.',
  'Your language changed in another session. Reload and try again.':'El idioma se ha cambiado en otra sesión. Vuelve a cargar la página e inténtalo de nuevo.'
};
