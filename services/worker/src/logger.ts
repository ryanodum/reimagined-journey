import { pino } from 'pino';
import { sanitizeLogLine } from '../../../packages/contracts/src/log-redaction.ts';

export const log = pino({
  name: 'worker',
  level: process.env.FSM_LOG_LEVEL || 'info',
  hooks: { streamWrite: sanitizeLogLine },
});
