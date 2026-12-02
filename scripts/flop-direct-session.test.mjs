import test from "node:test";
import assert from "node:assert/strict";
import {
  UNIT, FEE_RESERVE_RAW, decimalFromRaw, usableBalanceRaw, recoveryAction, readOfferPages, classifyRawOffer, exactOfferSignature,
} from "./flop-direct-session.mjs";

test("budget formatting uses raw 18 decimal units without rounding up", () => {
  assert.equal(decimalFromRaw(486_371_000_000_000_000n), "0.486371");
  assert.equal(decimalFromRaw(10n * UNIT), "10");
});

test("usable balance reserves the largest frozen amount and transaction fees", () => {
  assert.equal(usableBalanceRaw({ free: 516_371_000_000_000_000n, miscFrozen: 1n, feeFrozen: 10n }), 486_370_999_999_999_990n);
  assert.equal(usableBalanceRaw({ free: 40n, frozen: 35n }, 10n), 0n);
  assert.equal(FEE_RESERVE_RAW, 30_000_000_000_000_000n);
});

test("mailbox pages continue by offset until a short page", async () => {
  const offsets = [];
  const result = await readOfferPages(async ({ limit, offset }) => {
    offsets.push([limit, offset]);
    return offset === 0 ? Array.from({ length: 100 }, (_, i) => i) : [100];
  });
  assert.deepEqual(offsets, [[100, 0], [100, 100]]);
  assert.equal(result.rows.length, 101);
  assert.equal(result.complete, true);
});

test("recovery follows finalized open, pending ack and challenge windows", () => {
  assert.equal(recoveryAction({ state: "Open", block: 100n, end: 100n }).action, "wait");
  assert.equal(recoveryAction({ state: "Open", block: 101n, end: 100n }).action, "timeout");
  assert.equal(recoveryAction({ state: "PendingAck", block: 200n, end: 300n, ackDeadline: 199n }).action, "expireForceOpen");
  assert.equal(recoveryAction({ state: "SettlementPosted", block: 200n, end: 300n, challengeEnd: 200n }).action, "wait");
  assert.equal(recoveryAction({ state: "SettlementPosted", block: 201n, end: 300n, challengeEnd: 200n }).action, "finalize");
  assert.deepEqual(recoveryAction({ state: null, block: 10n, end: 5n, young: true }), { action: "wait", until: null });
});

test("raw offers are classified by registered identity, usable budget and spend floor", () => {
  const hash = "0x" + "a".repeat(64);
  const miner = "5" + "C".repeat(47);
  const base = {
    offer: { miner, modelHash: hash, precision: 2, enclaveKey: "0x" + "b".repeat(64), minEscrow: "500000000000000000", expiry: "120" },
    endpoint: "https://miner.example/session", minerSignature: "0x" + "c".repeat(128),
  };
  const context = {
    modelsByHash: new Map([["a".repeat(64), { precision: 2 }]]),
    payer: "5" + "D".repeat(47), excluded: new Set(), budgetRaw: 600_000_000_000_000_000n,
    minSpendRaw: 500_000_000_000_000_000n, finalizedBlock: 100n,
  };
  assert.equal(classifyRawOffer(base, context), null);
  assert.equal(classifyRawOffer({ ...base, offer: { ...base.offer, minEscrow: "700000000000000000" } }, context), "over_available_budget");
  assert.equal(classifyRawOffer({ ...base, offer: { ...base.offer, minEscrow: "400000000000000000" } }, context), null);
  assert.equal(classifyRawOffer({ ...base, offer: { ...base.offer, minEscrow: "400000000000000000" } }, { ...context, budgetRaw: 486_371_000_000_000_000n }), "usable_budget_below_refill_spend");
  assert.equal(classifyRawOffer(base, { ...context, excluded: new Set([miner]) }), "previously_refunded_miner");
  assert.equal(classifyRawOffer(base, { ...context, modelsByHash: new Map() }), "model_identity_unregistered");
});

test("opening requires the exact previously inspected miner signature", () => {
  const signature = "0x" + "a".repeat(128);
  assert.equal(exactOfferSignature([{ minerSignature: signature, offer: { nonce: 7 } }], signature)?.offer.nonce, 7);
  assert.equal(exactOfferSignature([{ minerSignature: "0x" + "b".repeat(128) }], signature), null);
});
