// Provider messages, stack traces and raw causes can contain private data.
const stages = new Set(['acknowledgement', 'session', 'settlement', 'inspect_finalized',
  'expire_force_open', 'timeout', 'cooperative_settlement', 'force_settle', 'finalize']);
const codes = new Set(['ACK_TIMEOUT', 'RECONCILIATION_UNKNOWN', 'TERMINAL_OUTCOME',
  'FORCE_OPEN_EXPIRED', 'TIMED_OUT_REFUNDED', 'BUYER_WRITE_NOT_AUTHORIZED',
  'CHANNEL_ENCLAVE_CHANGED', 'INTENT_MISMATCH', 'RECEIPT_MISMATCH',
  'DURABLE_JOURNAL_WRITE_REFUSED', 'DURABLE_JOURNAL_ACK_MISSING', 'INVALID_JOURNAL_SEQUENCE',
  'RECOVERY_CHANNEL_MISMATCH', 'RECOVERY_NOT_ELIGIBLE', 'RECOVERY_FEE_OUT_OF_BOUNDS',
  'RECOVERY_STATE_CHANGED', 'RECOVERY_REFUND_UNVERIFIED', 'EEXIST']);
const outcomes = new Set(['unknown', 'confirmed', 'rejected']);
const messages = new Map([
  ['turn tariff exceeds escrow', 'TURN_TARIFF_EXCEEDS_ESCROW'],
  ['miner did not advertise a session authentication challenge', 'SESSION_AUTH_CHALLENGE_MISSING'],
  ['finalized channel identity mismatch', 'FINALIZED_CHANNEL_IDENTITY_MISMATCH'],
  ['miner /session/info enclave key or miner mismatch', 'SESSION_INFO_SIGNER_MISMATCH'],
  ['miner /session/info model identity mismatch or not ready', 'SESSION_INFO_MODEL_OR_READINESS_MISMATCH'],
]);
export function safeFailure(error) {
  const found = new Set();
  const seen = new Set();
  let stage, recoveryStage, recoveryOutcome;
  function visit(e, depth) {
    if (!e || typeof e !== 'object' || depth > 8 || seen.has(e) || seen.size >= 24) return;
    seen.add(e);
    const { failure, recovery } = e.diagnostics ?? {};
    if (!stage && stages.has(failure?.stage)) stage = failure.stage;
    if (!recoveryStage && stages.has(recovery?.stage)) recoveryStage = recovery.stage;
    if (!recoveryOutcome && outcomes.has(recovery?.outcome)) recoveryOutcome = recovery.outcome;
    for (const code of [e.code, e.message, failure?.code, recovery?.code]) {
      if (codes.has(code)) found.add(code);
    }
    if (messages.has(e.message)) found.add(messages.get(e.message));
    visit(e.cause, depth + 1);
    if (Array.isArray(e.errors)) for (const child of e.errors.slice(0, 8)) visit(child, depth + 1);
  }
  visit(error, 0);
  return { stage: stage ?? 'unknown', recoveryStage, recoveryOutcome,
    codes: found.size ? [...found] : ['UNCLASSIFIED'] };
}
