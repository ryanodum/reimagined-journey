import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateFinancingOptions } from '../../packages/domains/src/money-services.ts';
import { appendSmsOptOutFooter, classifySmsConsentReply } from '../../packages/domains/src/sms-opt-out.ts';

test('financing previews expose no offers at either limit or between them', () => {
  for (const amount of ['49999', '50000', '150000', '6500000', '6500001']) {
    for (const currency of ['USD', 'CAD']) {
      for (const enabled of [true, false]) {
        assert.deepEqual(estimateFinancingOptions(amount, currency, enabled), {
          eligible: false, minMinor: '50000', maxMinor: '6500000', plans: [],
        });
      }
    }
  }
});

const replies = {
  opt_out: [
    'STOP', 'Stop.', 'STOP!', 'STOP please', 'Please stop', 'Stop, please!',
    '  ("STOP!")  ', 'stopall', 'STOP \n ALL', 'Unsubscribe', 'Unsubscribe me',
    'opt out', 'opt-out', 'optout', 'REVOKE', 'revoke consent', 'Quit', 'End',
    'stop texting', 'stop texting me', 'please stop texting me', 'stop messaging',
    'do not text', 'do not text me', "don't text", 'dont text', 'Don’t text me.',
    'no more texts', 'no more messages', 'remove me', 'take me off', 'take me off your list',
    'cancel', 'cancel.', 'cancel please', 'cancel texts', 'cancel sms', 'cancel messages',
    'cancel notifications', 'cancel my subscription', 'Could you please stop texting me?',
    'Do not text me again', 'Please stop messaging this number anymore',
    'STOP NOW', 'Stop it', 'stop pls', 'STOP🛑', 'stop 🛑', 'STOP STOP', 'Stop contacting me',
    'Do not contact me', "don't contact me", 'Opt me out', 'Wrong number stop', 'wrong number, stop',
    'Stop, wrong number', 'stop wrong number', '🛑 STOP 🛑',
  ],
  opt_in: ['START', 'Unstop.', 'resume', 'subscribe', 'yes start', 'START please!', 'Resume, please.'],
  none: [
    '', '---', 'Yes', 'See you at 2pm', "Don't stop by until 3pm", "Don't stop by before noon",
    'Please cancel my appointment tomorrow', "Can we cancel Tuesday's appointment?",
    "cancel Tuesday's visit", 'can we cancel the job', 'We need to end the job early',
    'End of driveway gate code is 1234', 'Please stop by', 'Start the job tomorrow',
    'Can you resume work?', 'Do not unsubscribe me', 'Do not start', 'yes please', 'Can you cancel?',
    'Can you stop by tomorrow?', "Can we cancel Tuesday's visit and reschedule?",
    "Please don't quit on the AC repair", 'When will you start the job?', 'Start time?', 'C', 'No',
  ],
} as const;

for (const [expected, bodies] of Object.entries(replies)) {
  for (const body of bodies) {
    test('SMS reply ' + JSON.stringify(body) + ' classifies as ' + expected, () => {
      assert.equal(classifySmsConsentReply(body), expected);
    });
  }
}

test('SMS automation appends the ASCII footer exactly once', () => {
  const body = 'Your appointment is tomorrow.';
  const result = appendSmsOptOutFooter(body);
  assert.equal(result, body + ' Reply STOP to opt out.');
  assert.match(result.slice(body.length), /^[ A-Za-z.]+$/);
  assert.equal(appendSmsOptOutFooter(result), result);
});

test('SMS automation preserves existing instructions and matches whole words', () => {
  for (const keyword of ['STOP', 'sToP', 'opt out', 'OPT-OUT', 'optout', 'Unsubscribe']) {
    const body = 'Reply ' + keyword + '.';
    assert.equal(appendSmsOptOutFooter(body), body);
  }
  for (const body of ['Text "STOP".', "Send 'STOP' to cancel.", 'Reply STOP to unsubscribe.',
    'Text STOP to stop', 'Opt out anytime', 'Unsubscribe anytime'])
    assert.equal(appendSmsOptOutFooter(body), body);
  for (const body of ['Your technician stopped by.', 'We will stop by at 2pm.', 'We offer non-stop service.',
    'Your warranty opt-out window closes Friday.'])
    assert.equal(appendSmsOptOutFooter(body), body + ' Reply STOP to opt out.');
});

test('SMS automation trims rendered text to fit the complete footer', () => {
  const footer = ' Reply STOP to opt out.';
  const body = 'x'.repeat(1600);
  assert.equal(appendSmsOptOutFooter(body), body.slice(0, 1600 - footer.length - 3) + '...' + footer);
  assert.equal(appendSmsOptOutFooter(body, 80), body.slice(0, 80 - footer.length - 3) + '...' + footer);
  assert.equal(appendSmsOptOutFooter(body + footer).length, 1600);
  assert.equal(appendSmsOptOutFooter('Reply STOP. ' + body, 80), 'Reply STOP. ' + 'x'.repeat(65) + '...');
  const emojiBody = 'x'.repeat(1600 - footer.length - 4) + '🛑' + body;
  assert.equal(appendSmsOptOutFooter(emojiBody), emojiBody.slice(0, emojiBody.indexOf('🛑')) + '...' + footer);
});
