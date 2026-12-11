import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { analyzeDocument, DocumentLimit } from '../../services/api/src/budget.ts';

test('Today charges selected scalar fields once and bounded crew and currencies per returned row', () => {
  const source = readFileSync(new URL('../../apps/web/components/workspace/Today.tsx', import.meta.url), 'utf8');
  const query = source.match(/'(query OfficeToday[^']+)'/)?.[1];
  assert.ok(query, 'Use the same operation as the staff screen.');
  const olderQuery: string = query.replace('profitFlags{id title marginBps} ', '');
  for (const offset of [0, 5, 25, 1000]) {
    const cost: number = analyzeDocument({query, variables:{crewOffset:offset, moneyOffset:offset}}).cost;
    assert.equal(cost, 254 + 5 * 4, 'Eight setup steps, two counts, the tenant ID and at most five profit flags');
    assert.equal(analyzeDocument({query:olderQuery, variables:{crewOffset:offset,moneyOffset:offset}}).cost,254);
    assert.ok(3 * cost < 2000, 'Three minute-polling screens leave capacity for staff actions.');
  }
  const queryWithFragments = `query Home($crew:Int=4,$money:Int=2){...Root}
    fragment Root on Query{alias:staffWorkspaceHome(crewLimit:$crew,moneyLimit:$money){...Fields}}
    fragment Fields on WorkspaceToday {moneyCount setup{crew} totals:money{currency}
      work{... on WorkspaceDay {members:crew{id name}}}}`;
  assert.equal(analyzeDocument({query:queryWithFragments}).cost, 25 + 1 + 2 + 2*2 + 1 + 4*3);
  assert.equal(analyzeDocument({query:queryWithFragments,variables:{crew:8}}).cost, 25 + 1 + 2 + 2*2 + 1 + 8*3);
  const legacy = '{staffWorkspaceHome{day work{done crew{id name}} money{currency}}}';
  assert.equal(analyzeDocument({query:legacy}).cost, 25 * 9);
  assert.equal(analyzeDocument({query:'{staffWorkspaceHome(moneyLimit:100){money{currency}}}'}).cost, 300);
  const invalidBound = 'query($n:Int){staffWorkspaceHome(crewLimit:$n,moneyLimit:1){day}}';
  for (const n of [null, 101, -1]) {
    assert.equal(analyzeDocument({query:invalidBound,variables:{n}}).cost, 50);
  }
  const aliases = Array.from({length:9},(_,i)=>'alias'+i+':staffWorkspaceHome(crewLimit:100,moneyLimit:100){money{currency owed}}');
  assert.throws(() => analyzeDocument({query:'{'+aliases.join(' ')+'}'}), DocumentLimit);
});
