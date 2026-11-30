import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { ApiPromise, WsProvider } from '@polkadot/api';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { FlopChainSubmitter } from './node_modules/@flop-labs/sdk/dist/compute-channel/flop-submitter.js';
import { loadExistingSigner } from './flop-external-runner.mjs';
import { createGitHubJournal } from './flop-github-journal.mjs';
import { safeFailure } from './flop-safe-diagnostics.mjs';
import { GENESIS, MAX_FEE, PAYER } from './flop-spend.mjs';

const CHANNEL = '0x6e2dc0161d77bd67633e5775856e52efb84388aeb4d5468505680fbf47524494';
const MINER = '5CXoZ2p3igZqQgTnTV4WGZ6raVqqEkoD8W94AfuRpeLPjMmY';
const ESCROW = 78_968_253_966_384_000n;
const M34_TARGET = Object.freeze({
  channel: '0x9475422d21593ce101d824d4d07919c7c73a9af356409785a4037ecdbd615ca1',
  miner: '5GsYgHrPcErxvfSDmDfWQzKL5FKha7hciLWuPAeZVasBRX9C',
  escrow: 3_000_000_000_000_000_000n,
});
const ORIGINAL_TARGET = Object.freeze({ channel: CHANNEL, miner: MINER, escrow: ESCROW });
const REPO = 'maho0638/reddragon-technocore';
const HASH = /^0x[0-9a-f]{64}$/;

export function validateRecovery(view, liveBudget = false, target = ORIGINAL_TARGET) {
  assert.ok(view.agent === PAYER && view.miner === target.miner && view.escrow === target.escrow,
    'RECOVERY_CHANNEL_MISMATCH');
  assert.ok(view.open && !view.transcript && view.consumed === 0n &&
    view.height > view.deadline, 'RECOVERY_NOT_ELIGIBLE');
  assert.ok(view.fee > 0n && (liveBudget ? view.fee < view.escrow : view.fee <= MAX_FEE) && view.reserve > 0n &&
    view.available >= view.reserve + view.fee, 'RECOVERY_FEE_OUT_OF_BOUNDS');
}

export async function inspectRecovery(api, approvedRuntime, liveBudget = false, target = ORIGINAL_TARGET) {
  assert.equal(api.genesisHash.toHex(), GENESIS);
  const head = await api.rpc.chain.getFinalizedHead();
  const at = await api.at(head);
  assert.equal(at.runtimeVersion.specVersion.toNumber(), approvedRuntime, 'RECOVERY_STATE_CHANGED');
  const [row, anchor, header, account, health, quote] = await Promise.all([
    at.query.computeChannel.channels(target.channel), at.query.computeChannel.channelAuthoredOpenedAt(target.channel),
    api.rpc.chain.getHeader(head), at.query.system.account(PAYER), api.rpc.system.health(),
    api.tx.computeChannel.timeout(target.channel).paymentInfo(PAYER),
  ]);
  assert.ok(row.isSome && !health.isSyncing.isTrue && health.peers.toNumber() > 0, 'RECOVERY_STATE_CHANGED');
  const c = row.unwrap();
  const opened = c.openedAt.toBigInt();
  const authored = anchor.isSome ? anchor.unwrap().toBigInt() : opened;
  const view = { agent: c.agent.toString(), miner: c.miner.toString(), escrow: c.escrow.toBigInt(),
    open: c.state.isOpen, transcript: c.transcriptRef.isSome, consumed: c.lockedComputeConsumed.toBigInt(),
    height: header.number.toBigInt(), deadline: (authored > opened ? authored : opened) + c.sla.maxDuration.toBigInt(),
    fee: quote.partialFee.toBigInt(), reserve: at.consts.balances.existentialDeposit.toBigInt(),
    available: account.data.free.toBigInt() - account.data.frozen.toBigInt() };
  validateRecovery(view, liveBudget, target);
  return view;
}

export async function recoverOnce({ api, signer, approvedRuntime, journal, liveBudget = false, guard = () => {}, target = ORIGINAL_TARGET }) {
  assert.equal(signer.address, PAYER);
  assert.equal(signer.type, 'ed25519');
  const currentRuntime = () => api.runtimeVersion.specVersion.toNumber();
  assert.equal(currentRuntime(), approvedRuntime, 'RECOVERY_STATE_CHANGED');
  await inspectRecovery(api, approvedRuntime, liveBudget, target);
  await journal({ status: 'recovery-reserved', channelId: target.channel, payer: PAYER,
    genesis: GENESIS, runtime: approvedRuntime });
  const submitter = new FlopChainSubmitter(api, signer, true);
  const { send, ...signed } = await submitter.prepare('computeChannel', 'timeout', [target.channel]);
  assert.equal(signed.signer, PAYER);
  assert.match(signed.txHash, HASH);
  await journal({ status: 'recovery-prepared', channelId: target.channel, ...signed });
  await inspectRecovery(api, approvedRuntime, liveBudget, target);
  assert.equal(currentRuntime(), approvedRuntime, 'RECOVERY_STATE_CHANGED');
  await guard();
  const submitted = await send();
  assert.equal(submitted.txHash, signed.txHash, 'RECOVERY_REFUND_UNVERIFIED');
  const { blockHash } = submitted;
  assert.match(blockHash ?? '', HASH, 'RECOVERY_REFUND_UNVERIFIED');
  const [block, at] = await Promise.all([api.rpc.chain.getBlock(blockHash), api.at(blockHash)]);
  const [events, row, account] = await Promise.all([at.query.system.events(),
    at.query.computeChannel.channels(target.channel), at.query.system.account(PAYER)]);
  const ix = block.block.extrinsics.findIndex(x => x.hash.toHex() === signed.txHash);
  assert.ok(ix >= 0 && row.isSome && row.unwrap().state.isClosed, 'RECOVERY_REFUND_UNVERIFIED');
  const scoped = events.filter(x => x.phase.isApplyExtrinsic && x.phase.asApplyExtrinsic.toNumber() === ix);
  const refunded = scoped.find(x => at.events.computeChannel.TimedOutRefunded.is(x.event))?.event.data;
  assert.ok(refunded && refunded[0].toHex() === target.channel && refunded[1].toBigInt() === target.escrow &&
    scoped.some(x => at.events.system.ExtrinsicSuccess.is(x.event)), 'RECOVERY_REFUND_UNVERIFIED');
  await journal({ status: 'recovery-finalized', channelId: target.channel, txHash: signed.txHash, blockHash, refunded: target.escrow });
  return { channelId: target.channel, txHash: signed.txHash, blockHash, refunded: target.escrow.toString(),
    finalizedBalanceBaseUnits: account.data.free.toString() };
}

async function main() {
  const env = process.env;
  assert.ok(['recover-timeout', 'recover-m34-timeout'].includes(env.FLOP_RUN_APPROVAL));
  const m34 = env.FLOP_RUN_APPROVAL === 'recover-m34-timeout';
  const target = m34 ? M34_TARGET : ORIGINAL_TARGET;
  assert.equal(env.GITHUB_RUN_ATTEMPT, '1');
  assert.equal(env.GITHUB_REPOSITORY, REPO);
  assert.equal(env.FLOP_EXPECTED_MINER, m34 ? 'm34' : 'm11');
  assert.match(env.FLOP_EXPECTED_RUNTIME ?? '', /^[1-9]\d*$/);
  const encoded = env.TECHNOCORE_PRIVATE_KEY_PKCS8_B64;
  const token = env.FLOP_JOURNAL_TOKEN;
  delete env.TECHNOCORE_PRIVATE_KEY_PKCS8_B64;
  delete env.FLOP_JOURNAL_TOKEN;
  const journal = createGitHubJournal({ token, repository: REPO, commit: env.FLOP_REVIEWED_COMMIT,
    runId: env.GITHUB_RUN_ID, recovery: true,
    ...(m34 ? { fetchImpl: (url, options) => {
      const base = `https://api.github.com/repos/${REPO}/contents/`;
      assert.equal(url, base + 'flop-testnet-first-inference-timeout.json');
      return fetch(base + 'flop-cli-m34-timeout.json', options);
    } } : {}),
  });
  await cryptoWaitReady();
  const signer = loadExistingSigner(encoded);
  let api;
  try {
    api = await ApiPromise.create({ provider: new WsProvider('wss://testnet.flop.network/'), noInitWarn: true });
    console.log(JSON.stringify(await recoverOnce({ api, signer, approvedRuntime: Number(env.FLOP_EXPECTED_RUNTIME), journal, liveBudget: true, target })));
  } finally {
    signer.lock();
    await api?.disconnect();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(JSON.stringify({ event: 'flop-timeout-recovery-failed', ...safeFailure(error) }));
    process.exitCode = 1;
  });
}
