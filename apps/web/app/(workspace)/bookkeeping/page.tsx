'use client';
import Books from '../../../../../packages/ui/src/books/Books';
import { graph } from '../../../lib/staff';
const operations: Record<string, [string, string]> = {
  'bank/link': ['createBookLink', 'BookLinkInput'],
  'bank/exchange': ['finishBookLink', 'BookExchangeInput'],
  'bank/sync': ['refreshBookFeed', 'BookItemInput'],
  'bank/disconnect': ['disconnectBookFeed', 'BookItemInput'],
  'bank/simulate': ['simulateBookFeed', 'BookSimulationInput'],
  'tasks/answer': ['answerBookTask', 'BookAnswerInput'],
  messages: ['sendBookMessage', 'BookMessageInput'],
  'reports/view': ['bookReport', 'BookPeriodInput'],
  'reports/export': ['exportBookReport', 'BookExportInput'],
  'catch-up': ['bookCatchup', 'BookCatchupInput'],
};
async function read() {
  return (await graph<{ bookWorkspace: never }>('{bookWorkspace}')).bookWorkspace;
}
async function send(operation: string, body: Record<string, unknown>) {
  const [name, input] = operations[operation];
  const kind = operation === 'reports/view' ? 'query' : 'mutation';
  return (
    await graph<Record<string, never>>(kind + '($i:' + input + '!){' + name + '(input:$i)}', { i: body })
  )[name];
}
export default function Subscriber() {
  return <Books operator={false} read={read} send={send} />;
}
