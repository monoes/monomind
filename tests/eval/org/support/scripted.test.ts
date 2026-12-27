// The mailbox may hand a role several queued messages as one delivery: the script still sees each of them.
import { describe, expect, it } from 'vitest';
import { formatMergedMessages } from '../../../../packages/@monomind/cli/src/orgrt/mailbox-merge.js';
import { scriptedSdk } from './scripted.js';

describe('scriptedSdk', () => {
  it('runs the script once per message of a merged delivery, in one turn', async () => {
    const seen: [number, string][] = [];
    const sdk = scriptedSdk((_role, turn, message) => {
      seen.push([turn, message]);
      return { cost: 1 };
    });
    const query = sdk.queryFn as unknown as (
      a: object,
    ) => AsyncIterable<{ total_cost_usd: number }>;
    const deliveries = ['a', formatMergedMessages(['b', 'c'])];
    const results: number[] = [];
    for await (const m of query({
      prompt: (async function* () {
        for (const content of deliveries) yield { message: { content } };
      })(),
      options: { systemPrompt: 'You are agent "boss"' },
    }))
      results.push(m.total_cost_usd);

    expect(seen).toEqual([
      [0, 'a'],
      [1, 'b'],
      [2, 'c'],
    ]);
    expect(sdk.messages.get('boss')).toEqual(['a', 'b', 'c']);
    expect(results).toEqual([1, 3]); // one result per delivery
  });
});
