import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export const UNIT = 10n ** 18n;
export const FEE_RESERVE_RAW = 30_000_000_000_000_000n;
export const REFILL_MIN_RAW_FALLBACK = 500_000_000_000_000_000n;
export const EXPECTED_GENESIS = "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800";
export const MAILBOX = "https://mailbox.testnet.flop.network";
const CATALOG = "https://gateway.testnet.flop.network/v1/models";
const TENSOR_PICK = "https://flop.tensormesh.app/api/pick";
const FLOPMESH_PICK = "https://live.138-201-203-184.sslip.io/pick";
const MAX_PAGES = 100;
const PAGE_SIZE = 100;
const HEX32 = /^(?:0x)?[a-f0-9]{64}$/i;
const SIGNATURE = /^0x[a-f0-9]{128}$/i;
const ACCOUNT = /^[1-9A-HJ-NP-Za-km-z]{47,49}$/;
const HTTPS_ORIGIN = /^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:\/[^\s]*)?$/;

export function toHex(value) {
  if (typeof value === "string") return value.startsWith("0x") ? value : `0x${value}`;
  return `0x${Buffer.from(value).toString("hex")}`;
}

export function normalizeHex(value) {
  return String(value ?? "").replace(/^0x/i, "").toLowerCase();
}

export function decimalFromRaw(raw, decimals = 18) {
  const n = BigInt(raw);
  const whole = n / UNIT;
  const fraction = (n % UNIT).toString().padStart(18, "0").slice(0, decimals).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : String(whole);
}

export function usableBalanceRaw({ free, frozen = 0n, miscFrozen = 0n, feeFrozen = 0n }, feeReserve = FEE_RESERVE_RAW) {
  const locked = [BigInt(frozen), BigInt(miscFrozen), BigInt(feeFrozen)].reduce((a, b) => a > b ? a : b);
  const spendable = BigInt(free) > locked ? BigInt(free) - locked : 0n;
  return spendable > feeReserve ? spendable - feeReserve : 0n;
}

export function recoveryAction({ state, block, end, ackDeadline = null, challengeEnd = null, young = false }) {
  if (state === null) return young ? { action: "wait", until: null } : { action: "done" };
  if (state === "Closed") return { action: "done" };
  if (state === "Open") return block > end ? { action: "timeout" } : { action: "wait", until: end + 1n };
  if (state === "PendingAck") {
    if (ackDeadline === null) return block > end ? { action: "expireForceOpen" } : { action: "wait", until: end + 1n };
    return block > ackDeadline ? { action: "expireForceOpen" } : { action: "wait", until: ackDeadline + 1n };
  }
  if (state === "SettlementPosted") {
    if (challengeEnd === null) return { action: "wait", until: null };
    return block > challengeEnd ? { action: "finalize" } : { action: "wait", until: challengeEnd + 1n };
  }
  return { action: "wait", until: null };
}

export function classifyRawOffer(row, { modelsByHash, payer, excluded, budgetRaw, minSpendRaw, finalizedBlock }) {
  const offer = row?.offer;
  if (!offer || typeof offer !== "object") return "malformed_offer";
  const miner = offer.miner;
  if (typeof miner !== "string" || !ACCOUNT.test(miner)) return "invalid_miner";
  if (miner === payer) return "self_miner";
  if (excluded.has(miner)) return "previously_refunded_miner";
  const hash = normalizeHex(offer.modelHash ?? offer.model_hash);
  const model = modelsByHash.get(hash);
  if (!model) return "model_identity_unregistered";
  if (!Number.isInteger(offer.precision) || offer.precision !== model.precision || offer.precision < 0 || offer.precision > 5) return "model_precision_mismatch";
  if (!HEX32.test(String(offer.enclaveKey ?? offer.enclave_key ?? ""))) return "invalid_enclave_key";
  if (!/^[1-9][0-9]{0,29}$/.test(String(offer.minEscrow ?? offer.min_escrow ?? ""))) return "invalid_minimum_escrow";
  const minEscrow = BigInt(offer.minEscrow ?? offer.min_escrow);
  if (minEscrow > budgetRaw) return "over_available_budget";
  if (budgetRaw < minSpendRaw) return "usable_budget_below_refill_spend";
  let expiry;
  try { expiry = BigInt(String(offer.expiry ?? 0)); } catch { return "invalid_expiry"; }
  if (expiry <= finalizedBlock) return "expired_at_finality";
  const signature = row.minerSignature ?? row.miner_signature;
  if (!SIGNATURE.test(String(signature ?? ""))) return "invalid_miner_signature";
  const endpoint = row.endpoint ?? row.minerEndpoint ?? row.miner_endpoint ?? row.url;
  if (typeof endpoint !== "string" || !HTTPS_ORIGIN.test(endpoint)) return "endpoint_missing_or_invalid";
  return null;
}

export async function readOfferPages(fetchPage, { pageSize = PAGE_SIZE, maxPages = MAX_PAGES } = {}) {
  const rows = [];
  const pageLengths = [];
  for (let page = 0; page < maxPages; page += 1) {
    const offset = page * pageSize;
    const data = await fetchPage({ limit: pageSize, offset });
    if (!Array.isArray(data)) throw new Error("mailbox_data_not_array");
    pageLengths.push(data.length);
    rows.push(...data.map((row) => ({ row, offset })));
    if (data.length < pageSize) return { rows, pageLengths, complete: true };
  }
  return { rows, pageLengths, complete: false };
}

export function exactOfferSignature(validatedOffers, signature) {
  const expected = String(signature ?? "").toLowerCase();
  return validatedOffers.find((item) => String(item.minerSignature ?? item.miner_signature ?? "").toLowerCase() === expected) ?? null;
}

async function requestJson(url, { timeoutMs = 12_000, headers = {} } = {}) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json", ...headers } });
  if (!response.ok) throw new Error(`http_${response.status}`);
  return response.json();
}

function getOfferSignature(item) {
  return item?.minerSignature ?? item?.miner_signature ?? item?.signature ?? "";
}

function getExpectedChannelId(intent) {
  const id = intent?.channelId ?? intent?.channel_id ?? intent?.id;
  if (typeof id !== "string" || !/^0x[a-f0-9]{64}$/i.test(id)) throw new Error("prepared_intent_missing_expected_channel_id");
  return id.toLowerCase();
}

async function loadSdk() {
  const sdk = await import("@flop-labs/sdk");
  const { Keyring } = await import("@polkadot/keyring");
  const { cryptoWaitReady } = await import("@polkadot/util-crypto");
  await cryptoWaitReady();
  return { sdk, Keyring };
}

async function connectReadOnly(sdk) {
  const profile = sdk.getFlopNetworkProfile("testnet");
  if (profile.expectedGenesisHash !== EXPECTED_GENESIS) throw new Error("configured_testnet_genesis_mismatch");
  const api = await sdk.connectFlopApi(profile.rpc, undefined, { expectedGenesisHash: EXPECTED_GENESIS });
  return { api, profile };
}

async function finalizedBalance(api, payer) {
  const head = await api.rpc.chain.getFinalizedHead();
  const block = BigInt((await api.rpc.chain.getHeader(head)).number.toString());
  const at = await api.at(head);
  const account = await at.query.system.account(payer);
  const data = account.data;
  const free = BigInt(data.free.toString());
  const frozenValues = [data.frozen, data.miscFrozen, data.feeFrozen].filter((value) => value !== undefined && value !== null).map((value) => BigInt(value.toString()));
  const frozen = frozenValues.reduce((a, b) => a > b ? a : b, 0n);
  return { block, finalizedHash: head.toHex(), freeRaw: free, availableRaw: free > frozen ? free - frozen : 0n, frozenRaw: frozen };
}

async function faucetMinimumSpend() {
  const limits = await requestJson("https://faucet.flop.network/limits", { timeoutMs: 12_000 });
  if (limits.network !== "testnet" || limits.claimService?.genesisHash !== EXPECTED_GENESIS || limits.faucet?.status !== "open") {
    throw new Error("faucet_testnet_identity_or_status_not_admitted");
  }
  const configured = limits.faucet?.agent?.minimumRefillSpendFlop;
  if (!/^\d+(?:\.\d{1,18})?$/.test(String(configured ?? ""))) throw new Error("faucet_minimum_spend_unavailable");
  if (limits.faucet.agent.rolloverRequiresSpend !== true || Number(limits.faucet.agent.cooldownSeconds) !== 86_400 || String(limits.faucet.agent.rolling24HourCapFlop) !== "10" || String(limits.faucet.agent.refillFlop) !== "10") {
    throw new Error("faucet_refill_quota_or_cooldown_policy_changed");
  }
  const [whole, frac = ""] = String(configured).split(".");
  return BigInt(whole) * UNIT + BigInt(frac.padEnd(18, "0") || "0");
}

async function queryPickers(catalogModels, budgetFlop) {
  const result = { tensor: "unavailable", flopmesh: { queried: catalogModels.length, available: 0, reasonCounts: {} } };
  try {
    const url = new URL(TENSOR_PICK);
    url.searchParams.set("flop", budgetFlop);
    const response = await requestJson(url, { timeoutMs: 12_000 });
    const model = response.model ?? response.model_slug;
    if (typeof model === "string" && catalogModels.some((item) => item.id === model)) result.tensor = "model_matched";
    else result.tensor = "invalid_or_unregistered_model";
  } catch (error) { result.tensor = `unavailable:${String(error.message).slice(0, 60)}`; }
  const update = (reason) => { result.flopmesh.reasonCounts[reason] = (result.flopmesh.reasonCounts[reason] ?? 0) + 1; };
  for (let i = 0; i < catalogModels.length; i += 5) {
    await Promise.all(catalogModels.slice(i, i + 5).map(async (model) => {
      try {
        const url = new URL(FLOPMESH_PICK);
        url.searchParams.set("model", model.id);
        url.searchParams.set("flop", budgetFlop);
        const picked = await requestJson(url, { timeoutMs: 5_000 });
        const returned = picked.model ?? picked.model_slug;
        if (returned !== model.id) { update("returned_model_mismatch"); return; }
        if (typeof picked.miner !== "string" || !ACCOUNT.test(picked.miner) || typeof picked.endpoint !== "string" || !HTTPS_ORIGIN.test(picked.endpoint)) { update("invalid_picker_identity_or_endpoint"); return; }
        result.flopmesh.available += 1;
        update("valid_model_and_miner_returned");
      } catch (error) {
        update(String(error.message).startsWith("http_") ? "http_error" : "timeout_or_network_error");
      }
    }));
  }
  return result;
}

async function discover() {
  const { sdk } = await loadSdk();
  const { api } = await connectReadOnly(sdk);
  try {
    const payer = process.env.FLOP_PAYER;
    if (!ACCOUNT.test(payer ?? "")) throw new Error("payer_address_invalid");
    const { block: finalizedBlock, finalizedHash, freeRaw, availableRaw, frozenRaw } = await finalizedBalance(api, payer);
    const feeReserve = FEE_RESERVE_RAW;
    const budgetRaw = availableRaw > feeReserve ? availableRaw - feeReserve : 0n;
    const minSpendRaw = await faucetMinimumSpend();
    const catalog = await requestJson(CATALOG, { timeoutMs: 12_000 });
    if (!Array.isArray(catalog.data)) throw new Error("model_catalog_schema_invalid");
    const catalogModels = catalog.data.filter((row) => typeof row?.id === "string" && HEX32.test(String(row?.["x-flop"]?.model_hash ?? "")) && Number.isInteger(row?.["x-flop"]?.precision) && row["x-flop"].precision >= 0 && row["x-flop"].precision <= 5)
      .map((row) => ({ id: row.id, hash: toHex(row["x-flop"].model_hash), normalizedHash: normalizeHex(row["x-flop"].model_hash), precision: row["x-flop"].precision, registryModel: row["x-flop"].registry_model ?? null, registryVersion: row["x-flop"].registry_version ?? null, decodePolicyHash: row["x-flop"].decode_policy_hash ?? null, backendModelName: row["x-flop"].backend_model_name ?? null }));
    if (catalogModels.length === 0) throw new Error("no_registered_model_identities");
    const modelsByHash = new Map(catalogModels.map((item) => [item.normalizedHash, item]));
    const budgetFlop = decimalFromRaw(budgetRaw);
    const picker = await queryPickers(catalogModels, budgetFlop);
    const excluded = new Set(JSON.parse(process.env.FLOP_EXCLUDED_MINERS ?? "[]"));
    const pages = await readOfferPages(async ({ limit, offset }) => {
      const url = new URL(`${MAILBOX}/api/session-offers`);
      url.searchParams.set("limit", String(limit));
      url.searchParams.set("offset", String(offset));
      const payload = await requestJson(url, { timeoutMs: 15_000 });
      return payload.data;
    });
    const reasons = {};
    const candidates = [];
    const groups = new Map();
    for (const { row, offset } of pages.rows) {
      const reason = classifyRawOffer(row, { modelsByHash, payer, excluded, budgetRaw, minSpendRaw, finalizedBlock });
      if (reason) { reasons[reason] = (reasons[reason] ?? 0) + 1; continue; }
      const offer = row.offer;
      const model = modelsByHash.get(normalizeHex(offer.modelHash ?? offer.model_hash));
      const signature = row.minerSignature ?? row.miner_signature;
      const key = `${offer.miner}|${model.normalizedHash}|${model.precision}`;
      if (!groups.has(key)) groups.set(key, { miner: offer.miner, model, rows: [] });
      groups.get(key).rows.push({ row, offset, signature, model });
    }
    const { api: offerApi } = await connectReadOnly(sdk);
    try {
      const readonlyApi = sdk.FlopClient.fromApiReadOnly(offerApi).api;
      const groupList = [...groups.values()];
      for (let i = 0; i < groupList.length; i += 4) {
        await Promise.all(groupList.slice(i, i + 4).map(async (group) => {
          let validated;
          try {
            const response = await sdk.listDirectSessionOffers({
              api: readonlyApi, indexerUrl: MAILBOX, miner: group.miner,
              modelHash: Buffer.from(group.model.normalizedHash, "hex"), precision: group.model.precision,
              maxFlop: budgetRaw,
            });
            validated = response.offers ?? [];
          } catch {
            reasons.sdk_query_or_finality_rejected = (reasons.sdk_query_or_finality_rejected ?? 0) + group.rows.length;
            return;
          }
          for (const raw of group.rows) {
            const exact = exactOfferSignature(validated, raw.signature);
            if (!exact) {
              reasons.sdk_signature_nonce_expiry_fee_or_page_rejected = (reasons.sdk_signature_nonce_expiry_fee_or_page_rejected ?? 0) + 1;
              continue;
            }
            const o = exact.offer ?? raw.row.offer;
            const minEscrowRaw = BigInt(o.minEscrow ?? o.min_escrow);
            if (minEscrowRaw > budgetRaw || budgetRaw < minSpendRaw) {
              reasons.sdk_valid_but_spend_floor_or_budget = (reasons.sdk_valid_but_spend_floor_or_budget ?? 0) + 1;
              continue;
            }
            const escrowRaw = minEscrowRaw < minSpendRaw ? minSpendRaw : minEscrowRaw;
            candidates.push({
              miner: o.miner, endpoint: raw.row.endpoint ?? raw.row.minerEndpoint ?? raw.row.miner_endpoint ?? raw.row.url,
              model: raw.model.id, modelHash: raw.model.hash, precision: raw.model.precision,
              enclaveKey: toHex(o.enclaveKey ?? o.enclave_key), minEscrowRaw: String(minEscrowRaw), escrowRaw: String(escrowRaw),
              signature: raw.signature, offerNonce: String(o.nonce), expiry: String(o.expiry),
              offset: raw.offset, finalizedBlock: String(response.finalizedBlock ?? finalizedBlock),
              registryModel: raw.model.registryModel, registryVersion: raw.model.registryVersion,
              decodePolicyHash: raw.model.decodePolicyHash, backendModelName: raw.model.backendModelName,
            });
          }
        }));
      }
    } finally { await offerApi.disconnect(); }
    candidates.sort((a, b) => BigInt(a.escrowRaw) < BigInt(b.escrowRaw) ? -1 : BigInt(a.escrowRaw) > BigInt(b.escrowRaw) ? 1 : a.model.localeCompare(b.model));
    const selected = candidates[0] ?? null;
    if (pages.complete !== true) reasons.pagination_limit_reached = 1;
    const output = {
      ok: true, payer, finalizedBlock: String(finalizedBlock), finalizedHash,
      freeBalanceRaw: String(freeRaw), availableBalanceRaw: String(availableRaw), frozenRaw: String(frozenRaw),
      feeReserveRaw: String(feeReserve), budgetRaw: String(budgetRaw), budgetFlop,
      minSpendRaw: String(minSpendRaw), modelCount: catalogModels.length,
      pageCount: pages.pageLengths.length, pageLengths: pages.pageLengths, rowsScanned: pages.rows.length,
      paginationComplete: pages.complete, picker, reasonCounts: reasons,
      sdkValidatedCandidateCount: candidates.length, selected,
    };
    await writeFile(process.env.FLOP_DISCOVERY_OUT, JSON.stringify(output));
    process.stdout.write(JSON.stringify({ budgetFlop, finalizedBlock: output.finalizedBlock, modelCount: output.modelCount, pageCount: output.pageCount, rowsScanned: output.rowsScanned, paginationComplete: output.paginationComplete, picker, reasonCounts: reasons, sdkValidatedCandidateCount: candidates.length, selected: selected ? { model: selected.model, minEscrowRaw: selected.minEscrowRaw, escrowRaw: selected.escrowRaw, offerNonce: selected.offerNonce, offset: selected.offset } : null }));
    if (selected) process.exitCode = 0;
    else process.exitCode = 4;
  } finally { await api.disconnect(); }
}

async function encryptIntent(intent, password, aadText) {
  if (!password) throw new Error("keystore_password_missing_for_recovery_encryption");
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(password, salt, 32);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aadText));
  const plain = Buffer.from(JSON.stringify(intent, (_, value) => typeof value === "bigint" ? value.toString() : value));
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { algorithm: "aes-256-gcm+scrypt", salt: salt.toString("hex"), iv: iv.toString("hex"), tag: cipher.getAuthTag().toString("hex"), ciphertext: ciphertext.toString("base64") };
}

async function persistPreparedIntent(state, expectedSha, intent, offer) {
  const channelId = getExpectedChannelId(intent);
  const encryptedIntent = await encryptIntent(intent, process.env.FLOP_KEYSTORE_PASSWORD, `${process.env.FLOP_PAYER}:${EXPECTED_GENESIS}:${channelId}`);
  const current = await requestJson(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/contents/flop-cli-hourly.json?ref=flop-inference-state`, {
    timeoutMs: 15_000,
    headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, "x-github-api-version": "2022-11-28" },
  });
  if (!/^[a-f0-9]{40}$/.test(current.sha ?? "") || current.sha !== expectedSha) throw new Error("durable_state_changed_before_prepared_intent");
  const existing = JSON.parse(Buffer.from(current.content, "base64").toString("utf8"));
  if (existing.attempt?.run_id !== process.env.GITHUB_RUN_ID || existing.phase !== "inference-pending") throw new Error("durable_attempt_identity_mismatch");
  const next = {
    ...existing,
    channel: channelId,
    attempt: {
      ...existing.attempt,
      expected_channel_id: channelId,
      target_genesis: EXPECTED_GENESIS,
      selected_offer: { signature: offer.signature, miner: offer.miner, model: offer.model, model_hash: offer.modelHash, precision: offer.precision, nonce: offer.offerNonce, expiry: offer.expiry, min_escrow_raw: offer.minEscrowRaw, requested_escrow_raw: offer.escrowRaw, mailbox_offset: offer.offset, finalized_block: offer.finalizedBlock },
      encrypted_recovery_intent: encryptedIntent,
      intent_saved_at: new Date().toISOString(),
    },
  };
  const put = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/contents/flop-cli-hourly.json`, {
    method: "PUT", signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" },
    body: JSON.stringify({ message: "Persist encrypted FLOP session recovery intent", branch: "flop-inference-state", sha: current.sha, content: Buffer.from(JSON.stringify(next)).toString("base64") }),
  });
  if (!put.ok) throw new Error(`durable_intent_write_http_${put.status}`);
  const response = await put.json();
  const newSha = response.content?.sha;
  if (!/^[a-f0-9]{40}$/.test(newSha ?? "")) throw new Error("durable_intent_write_missing_blob_sha");
  await writeFile(process.env.FLOP_STATE_AFTER, JSON.stringify({ state: next, sha: newSha }));
  return channelId;
}

async function runSession() {
  const { sdk, Keyring } = await loadSdk();
  const { api, profile } = await connectReadOnly(sdk);
  let client;
  try {
    const signer = new Keyring({ type: "ed25519" }).addFromJson(JSON.parse(await readFile(process.env.FLOP_KEYSTORE_PATH, "utf8")));
    signer.decodePkcs8(process.env.FLOP_KEYSTORE_PASSWORD);
    if (signer.address !== process.env.FLOP_PAYER) throw new Error("signer_address_mismatch");
    client = await sdk.FlopClient.createWithKeypair(profile.rpc, signer, { expectedGenesisHash: EXPECTED_GENESIS });
    const offer = JSON.parse(await readFile(process.env.FLOP_SELECTED_OFFER, "utf8"));
    if (!SIGNATURE.test(offer.signature ?? "")) throw new Error("selected_offer_signature_invalid");
    const budgetRaw = BigInt(process.env.FLOP_BUDGET_RAW);
    const minSpendRaw = BigInt(process.env.FLOP_MIN_SPEND_RAW);
    const escrowRaw = BigInt(offer.escrowRaw ?? offer.minEscrowRaw) < minSpendRaw ? minSpendRaw : BigInt(offer.escrowRaw ?? offer.minEscrowRaw);
    if (escrowRaw > budgetRaw) throw new Error("selected_escrow_exceeds_finalized_usable_budget");
    const { block } = await finalizedBalance(client.api, process.env.FLOP_PAYER);
    const modelHash = Buffer.from(normalizeHex(offer.modelHash), "hex");
    const listed = await sdk.listDirectSessionOffers({ api: sdk.FlopClient.fromApiReadOnly(client.api).api, indexerUrl: MAILBOX, miner: offer.miner, modelHash, precision: Number(offer.precision), maxFlop: budgetRaw });
    const current = exactOfferSignature(listed.offers ?? [], offer.signature);
    if (!current) throw new Error("pinned_offer_signature_no_longer_valid_at_finality");
    if (BigInt(current.offer.expiry) <= block) throw new Error("pinned_offer_expired_at_finality");
    const catalog = await requestJson(CATALOG, { timeoutMs: 10_000 });
    const modelRow = catalog.data?.find((row) => row.id === offer.model);
    const f = modelRow?.["x-flop"];
    if (!f || normalizeHex(f.model_hash) !== normalizeHex(offer.modelHash) || Number(f.precision) !== Number(offer.precision) || !f.registry_model || !f.registry_version || !f.backend_model_name || !HEX32.test(String(f.decode_policy_hash ?? ""))) throw new Error("pinned_model_identity_mismatch");
    const { decodeAddress } = await import("@polkadot/util-crypto");
    const { hexToU8a } = await import("@polkadot/util");
    await sdk.computeChannel.ready();
    const identity = {
      requestedSlug: modelRow.id, registryModel: f.registry_model, registryVersion: String(f.registry_version),
      modelHash: hexToU8a(toHex(f.model_hash)), precision: Number(f.precision),
      decodePolicyHash: hexToU8a(toHex(f.decode_policy_hash)), measuredRoot: hexToU8a(toHex(f.model_hash)),
      backendModelName: f.backend_model_name,
    };
    const evidence = await sdk.computeChannel.fetchSessionInfoEvidence(offer.endpoint, {
      genesisHash: hexToU8a(EXPECTED_GENESIS), account: decodeAddress(offer.miner),
      enclaveKey: hexToU8a(offer.enclaveKey), modelIdentity: identity,
    });
    if (!evidence || typeof evidence !== "object" || Object.keys(evidence).length === 0) throw new Error("session_info_evidence_missing");
    let preparedChannel = null;
    const result = await sdk.runDirectSession({
      api: client.api, signer: client.signer, miner: offer.miner, model: offer.model, endpoint: offer.endpoint,
      indexerUrl: MAILBOX, via: "offer", maxFlop: escrowRaw,
      maxTokens: 256, prompt: process.env.FLOP_TASK_PROMPT,
      async onPrepared(intent) {
        preparedChannel = await persistPreparedIntent(JSON.parse(process.env.FLOP_STATE_B64 ? Buffer.from(process.env.FLOP_STATE_B64, "base64").toString("utf8") : "{}"), process.env.FLOP_STATE_SHA, intent, offer);
      },
      async beforeOpen(method, args) {
        if (!preparedChannel) throw new Error("recovery_intent_not_persisted_before_open");
        if (!["openChannelWithOffer", "openChannelWithProfiledOffer"].includes(method)) throw new Error("unexpected_open_method");
        const submittedSignature = `0x${Buffer.from(args[1]).toString("hex")}`.toLowerCase();
        if (submittedSignature !== offer.signature.toLowerCase()) throw new Error("selected_offer_signature_changed_before_open");
        if (!/^0x[a-f0-9]{64}$/i.test(preparedChannel)) throw new Error("prepared_channel_id_invalid");
      },
    });
    const settleTx = result.settleTx ?? result.settle_tx ?? result.settlementTx ?? result.settlement_tx;
    const channel = result.channelId ?? result.channel ?? result.channel_id;
    const reply = typeof result.reply === "string" ? result.reply : typeof result.content === "string" ? result.content : "";
    const verifiedTurns = Number(result.verifiedTurns ?? result.verified_turns ?? result.turns?.length ?? result.receipts?.length ?? 0);
    if (!/^0x[a-f0-9]{64}$/i.test(String(settleTx ?? "")) || !/^0x[a-f0-9]{64}$/i.test(String(channel ?? "")) || verifiedTurns < 1 || reply.length === 0 || preparedChannel !== String(channel).toLowerCase()) throw new Error("sdk_result_missing_verified_reply_channel_or_settlement");
    await writeFile(process.env.FLOP_RESULT_PATH, JSON.stringify({ cooperative: true, verified_turns: verifiedTurns, reply, channel: String(channel).toLowerCase(), settle_tx: settleTx }));
    process.stdout.write(JSON.stringify({ channel: String(channel).toLowerCase(), settleTx, verifiedTurns, replyChars: reply.length, pinnedOffer: offer.signature }));
  } finally {
    if (client) await client.disconnect();
    await api.disconnect();
  }
}

async function recoverOnce() {
  const { sdk, Keyring } = await loadSdk();
  const profile = sdk.getFlopNetworkProfile("testnet");
  if (profile.expectedGenesisHash !== EXPECTED_GENESIS) throw new Error("recovery_genesis_mismatch");
  const signer = new Keyring({ type: "ed25519" }).addFromJson(JSON.parse(await readFile(process.env.FLOP_KEYSTORE_PATH, "utf8")));
  signer.decodePkcs8(process.env.FLOP_KEYSTORE_PASSWORD);
  const client = await sdk.FlopClient.createWithKeypair(profile.rpc, signer, { expectedGenesisHash: EXPECTED_GENESIS });
  try {
    if (client.address !== process.env.FLOP_PAYER) throw new Error("recovery_payer_mismatch");
    const channelId = process.env.FLOP_RECOVERY_CHANNEL;
    if (!/^0x[a-f0-9]{64}$/i.test(channelId ?? "")) throw new Error("recovery_channel_id_invalid");
    const api = client.api;
    const head = await api.rpc.chain.getFinalizedHead();
    const at = await api.at(head);
    const block = BigInt((await api.rpc.chain.getHeader(head)).number.toString());
    const raw = await at.query.computeChannel.channels(channelId);
    if (!raw.isSome) { process.stdout.write(JSON.stringify({ action: "wait", reason: "finalized_channel_not_found_yet", block: String(block) })); return; }
    const channel = raw.unwrap();
    if (channel.agent.toString() !== client.address) throw new Error("recovery_channel_payer_mismatch");
    const state = channel.state.type;
    const end = BigInt(channel.openedAt.toString()) + BigInt(channel.sla.maxDuration.toString());
    const explorer = JSON.parse(await readFile(process.env.FLOP_EXPLORER_CHANNEL, "utf8"));
    const ackValue = explorer.ackDeadline ?? explorer.ack_deadline;
    const ackDeadline = ackValue ? BigInt(ackValue) : null;
    const posted = state === "SettlementPosted" ? channel.state.value ?? channel.state.asSettlementPosted : null;
    const challengeEnd = posted ? BigInt(posted.challengeEnd.toString()) : null;
    const plan = recoveryAction({ state, block, end, ackDeadline, challengeEnd });
    if (plan.action === "done" || plan.action === "wait") { process.stdout.write(JSON.stringify({ action: plan.action, state, block: String(block), until: plan.until === null ? null : String(plan.until) })); return; }
    if (plan.action === "timeout") {
      const consumed = channel.lockedComputeConsumed ?? channel.locked_compute_consumed;
      if (consumed === undefined || BigInt(consumed.toString()) !== 0n) throw new Error("timeout_blocked_without_finalized_zero_consumption");
    }
    const cc = sdk.computeChannel;
    const chain = new cc.ComputeChannelChainClient(new cc.FlopChainSubmitter(api, client.signer, true));
    const id = (await import("@polkadot/util")).hexToU8a(channelId);
    let sent;
    if (plan.action === "timeout") sent = await chain.timeout(id);
    else if (plan.action === "expireForceOpen") sent = await chain.expireForceOpen(id);
    else if (plan.action === "finalize") sent = await chain.finalize(id);
    else throw new Error("unsupported_recovery_action");
    process.stdout.write(JSON.stringify({ action: plan.action, state, tx: String(sent.txHash), channel: channelId, finalizedBlock: String(block) }));
  } finally { await client.disconnect(); }
}

async function main() {
  const mode = process.argv[2];
  if (mode === "discover") return discover();
  if (mode === "run") return runSession();
  if (mode === "recover") return recoverOnce();
  throw new Error("usage: flop-direct-session.mjs discover|run|recover");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    const message = String(error?.message ?? error).replace(/[\r\n\t]/g, " ").slice(0, 220);
    process.stderr.write(`FLOP_DIRECT_SESSION_ERROR ${message}\n`);
    process.exitCode = 1;
  });
}
