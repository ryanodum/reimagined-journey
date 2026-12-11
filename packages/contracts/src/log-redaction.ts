const sensitiveLogKey = /^(password|passcode|token|access_?token|refresh_?token|secret|api_?key|authorization|cookie|set-cookie|x-fsm-source-proof)$/i;

function redactLogFields(record: Record<string, unknown>, depth: number): void {
  for (const key of Object.keys(record)) {
    const value = record[key];
    if (sensitiveLogKey.test(key)) record[key] = '[Redacted]';
    else if (value !== null && typeof value === 'object') {
      if (depth >= 64) record[key] = '[Truncated]';
      else redactLogFields(value as Record<string, unknown>, depth + 1);
    }
  }
}

export function sanitizeLogLine(line: string): string {
  // Pino has already handled circular references, request/error serializers and child bindings.
  const record = JSON.parse(line);
  redactLogFields(record, 0);
  return JSON.stringify(record) + '\n';
}
