import assert from 'node:assert/strict';
import { test } from 'node:test';
import { safeFailure } from './flop-safe-diagnostics.mjs';
import { validateRecovery } from './flop-timeout-recovery.mjs';
import { createGitHubJournal } from './flop-github-journal.mjs';
import { PAYER, GENESIS, MAX_FEE } from './flop-spend.mjs';

test('diagnostics classify nested SDK and recovery failures without leaking arbitrary data', () => {
  const e = new Error('private request', { cause: new AggregateError([
    new Error('turn tariff exceeds escrow'), new Error('BUYER_WRITE_NOT_AUTHORIZED'),
    new Error('private signature')]) });
  e.diagnostics = { failure: { stage: 'session', code: 'private-code' },
    recovery: { stage: 'timeout', outcome: 'unknown' } };
  assert.deepEqual(safeFailure(e), { stage: 'session', recoveryStage: 'timeout',
    recoveryOutcome: 'unknown', codes: ['TURN_TARIFF_EXCEEDS_ESCROW', 'BUYER_WRITE_NOT_AUTHORIZED'] });
});

test('timeout requires the intended unserved and expired channel, fee ceiling and account reserve', () => {
  const ok = { agent: PAYER, miner: '5CXoZ2p3igZqQgTnTV4WGZ6raVqqEkoD8W94AfuRpeLPjMmY',
    escrow: 78_968_253_966_384_000n, open: true, transcript: false, consumed: 0n,
    height: 121n, deadline: 120n, fee: 5n, reserve: 10n, available: 15n };
  validateRecovery(ok);
  for (const invalid of [{ agent: 'wrong' }, { open: false }, { transcript: true }, { consumed: 1n },
    { height: 120n }, { available: 14n }, { fee: MAX_FEE + 1n }]) {
    assert.throws(() => validateRecovery({ ...ok, ...invalid }), /RECOVERY_/);
  }
});

test('recovery uses a separate ordered journal and rejects duplicate reservation', async () => {
  const requests = [];
  const context = { token: 'test', repository: 'maho0638/reddragon-technocore',
    commit: 'a'.repeat(40), runId: '1', recovery: true,
    fetchImpl: async (url, req) => {
      const body = JSON.parse(req.body);
      requests.push({ url, sha: body.sha });
      const status = requests.length === 1 ? 201 : body.sha ? 200 : 422;
      return { status, json: async () => ({ content: { sha: 'b'.repeat(40) } }) };
    } };
  const reservation = { status: 'recovery-reserved', channelId: GENESIS, payer: PAYER, genesis: GENESIS, runtime: 1014040 };
  const first = createGitHubJournal(context);
  await first(reservation);
  await assert.rejects(first({ status: 'recovery-finalized' }), /INVALID_JOURNAL_SEQUENCE/);
  await first({ status: 'recovery-prepared', channelId: GENESIS, txHash: GENESIS,
    accountNonce: 1n, eraBirth: 2n, eraPeriod: 64n });
  await assert.rejects(createGitHubJournal(context)(reservation), /DURABLE_JOURNAL_WRITE_REFUSED/);
  assert.deepEqual(requests.map(x => x.sha), [undefined, 'b'.repeat(40), undefined]);
  assert.ok(requests.every(x => x.url.endsWith('/flop-testnet-first-inference-timeout.json')));
});
