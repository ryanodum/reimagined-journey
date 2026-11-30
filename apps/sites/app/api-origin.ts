export function formApi(token: string) {
  const origin = new URL(process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000');
  if (!['http:', 'https:'].includes(origin.protocol)) throw new Error('Invalid FSM_API_ORIGIN');
  return new URL('/public/forms/' + encodeURIComponent(token), origin).href;
}
