import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileDraft } from '../../apps/web/components/quotes/quote-reconciliation.ts';

test('reviewing a stale quote preserves unrelated winning fields and added lines', () => {
  const base = { terms: 'net 30', lines: [{ id: 'a', name: 'Mow', quantity: '1' }] };
  const mine = { terms: 'net 30', lines: [{ id: 'a', name: 'Trim', quantity: '1' }] };
  const saved = { terms: 'net 15', lines: [{ id: 'a', name: 'Clean', quantity: '2' }, { id: 'b', name: 'Haul', quantity: '1' }] };
  const review = reconcileDraft(base,mine,saved);
  assert.equal(review.ready,false);
  assert.deepEqual(review.differences.map(d=>d.path), ['lines.a.name']);
  const applied = reconcileDraft(base,mine,saved,{ 'lines.a.name': 'mine' });
  assert.equal(applied.ready,true);
  assert.deepEqual(applied.merged,{ ...saved, lines:[{ ...saved.lines[0]!, name:'Trim' }, saved.lines[1]!] });
  assert.deepEqual(reconcileDraft(base,mine,saved,{'lines.a.name':'saved'}).merged,saved);
});

test('deleting an edited line or reordering the same rows needs a separate explicit decision', () => {
  const lines = ['a','b','c'].map(id=>({id,name:id}));
  const deletion=reconcileDraft({lines},{lines:lines.slice(1)},{lines:[{id:'a',name:'Changed'},...lines.slice(1)]});
  assert.equal(deletion.ready,false);
  assert.equal(deletion.differences[0]?.path,'lines.a');
  assert.equal(deletion.merged.lines[0]?.name,'Changed');
  const base={lines},mine={lines:[lines[1]!,lines[0]!,lines[2]!] },saved={lines:[lines[2]!,lines[1]!,lines[0]!]};
  assert.equal(reconcileDraft(base,mine,saved).ready,false);
  assert.deepEqual(reconcileDraft(base,mine,saved,{'lines.order':'mine'}).merged,mine);
});
