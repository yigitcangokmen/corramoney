import {
  add,
  cashInMemo,
  compare,
  FIAT,
  sameAsset,
  toDecimal,
  withSlippage,
  type AssetId,
  type Corridor,
  type Payment,
  type PaymentKind,
  type PaymentState,
  type QuoteRequest,
  type Quote,
  type Sep24Callback,
} from '@corra/shared';
import { assertBoundPayment, signedSequence, signedSourceAccount, UnboundTransactionError, type Deposit, type StellarGateway } from '@corra/stellar';
import * as E from './errors';
import { SagaError } from './errors';
import { isAllowedTransition, isTerminal } from './transitions';
import type { SagaStore } from './store';

export type AnchorQuote = { id: string; expiresAt: number };

export type SagaDeps = {
  store: SagaStore;
  gateway: StellarGateway;
  networkPassphrase: string;
  /** Issuer of the corridor test assets. */
  corridorIssuer: string;
  /** Account the anchor pays cash-in deposits from. */
  anchorDistribution: string;
  anchorId: string;
  /** Optional SEP-38 firm quote, passed through unchanged. */
  anchorQuote?: (q: { source: Quote['source']; dest: Quote['dest'] }) => Promise<AnchorQuote | null>;
  now?: () => number;
  newId?: (prefix: string) => string;
  slippageBps?: number;
  quoteTtlMs?: number;
  /** Structured events (send.created, send.settled, send.failed). Default: none. */
  log?: (line: { evt: string } & Record<string, unknown>) => void;
};

export type ConfirmInput = {
  sender: string;
  recipient: string;
  signedXdr: string;
  idemKey: string;
  /** The anchor's SEP-38 firm quote for the cash-in leg, recorded unchanged. */
  anchorQuote?: AnchorQuote;
  /** Default 'cash_in' (Phase 1); 'balance' pays from TESTMXN the sender already holds. */
  kind?: PaymentKind;
  /**
   * Balance only: the caller's per-sender rate limit, taken once the blob is proven to be the
   * sender's and no in-flight or landed payment explains it; false refuses 429 RATE_LIMITED.
   */
  admit?: () => boolean;
};

const defaultId = (prefix: string) => `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;

/** Unambiguous alphabet (no 0/O, 1/I/L). 31^6 is about 887 million ids. */
const B32 = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function publicId(): string {
  const out: string[] = [];
  while (out.length < 6) {
    for (const b of crypto.getRandomValues(new Uint8Array(8))) {
      // Rejection sampling: 248 = 8 * 31, so every symbol is equally likely.
      if (b < 248 && out.length < 6) out.push(B32[b % 31]);
    }
  }
  return 'CORRA-' + out.join('');
}

/**
 * How long after maxTime a payment must stay unseen on chain before it is declared EXPIRED.
 * A transaction cannot enter a ledger after its maxTime, so the only risk is reading from a
 * Horizon that has not ingested the last ledgers yet; this margin covers that lag.
 */
export const EXPIRY_GRACE_SEC = 120;
/** The reason recorded when the sender's other transactions used up the payment's sequence window, or its account is gone. */
export const SEQUENCE_GONE = 'payment account sequence left the signing window';
/** How many re-signs back a payment looks for a deposit it can reuse. */
const MAX_RESIGN_CHAIN = 5;

type Outcome = 'success' | 'cap_exceeded' | 'failed';
const outcomeOf = (codes?: string): Outcome =>
  codes === 'op_over_source_max' || codes === 'op_over_sendmax' ? 'cap_exceeded' : 'failed';
const firstOpCode = (codes: unknown): string | undefined => {
  const c = codes as { operations?: string[]; inner_transaction?: string; transaction?: string } | undefined;
  return c?.operations?.find((x) => x !== 'op_success') ?? c?.inner_transaction ?? c?.transaction;
};

export function createSaga(deps: SagaDeps) {
  const now = deps.now ?? Date.now;
  const nowSec = () => Math.floor(now() / 1000);
  const newId = deps.newId ?? defaultId;
  const slippageBps = deps.slippageBps ?? 150;
  const quoteTtlMs = deps.quoteTtlMs ?? 120_000;
  const log = deps.log ?? (() => {});
  const { store, gateway } = deps;

  const assetFor = (currency: string): AssetId => {
    const f = Object.values(FIAT).find((x) => x.currency === currency);
    if (!f) throw E.noPath();
    return { code: f.code, issuer: deps.corridorIssuer };
  };

  // One advance at a time per payment inside this process; the store's conditional
  // transition protects across processes.
  const inflight = new Map<string, Promise<Payment>>();

  /** Every state change goes through here, so the transition table is enforced, not just documented. */
  function move(p: Payment, to: PaymentState, patch: Parameters<SagaStore['transition']>[3], data?: Record<string, unknown>) {
    if (!isAllowedTransition(p.state, to)) throw E.illegalTransition(p.state, to);
    return store.transition(p.id, p.state, to, patch, { type: to, from: p.state, to, ...(data ? { data } : {}) });
  }

  async function quote(req: QuoteRequest): Promise<Quote> {
    const sourceAsset = assetFor(req.corridor.from.currency);
    if (!sameAsset(req.destAmount.asset, assetFor(req.corridor.to.currency))) throw E.noPath();
    const route = await gateway.findStrictReceivePath({ sourceAsset, dest: req.destAmount });
    if (!route) throw E.noPath();
    const anchor = deps.anchorQuote ? await deps.anchorQuote({ source: route.source, dest: req.destAmount }) : null;
    const q: Quote = {
      id: newId('qt'),
      mode: 'strict_receive',
      corridor: req.corridor,
      source: route.source,
      dest: req.destAmount,
      path: route.path,
      maxSend: withSlippage(route.source, slippageBps),
      slippageBps,
      expiresAt: now() + quoteTtlMs,
      ...(anchor ? { anchorQuoteId: anchor.id, anchorQuoteExpiresAt: anchor.expiresAt } : {}),
    };
    await store.saveQuote(q);
    return q;
  }

  const NOT_PAYMENT_ACCOUNT = "source is not the sender's payment account: set up the account first if you have none";

  /**
   * The blob checked offline first, against its own transaction source: operation source, the
   * sender's signature, shape and TTL, so a junk or unsigned blob is refused with no network call.
   * Only then is that source checked on chain (one account read): anyone can add the sender as a
   * signer of many accounts, so where the real one sorts in the ?signer= listing must not decide.
   * The refusal has one fixed wording: the listing is never read here, so a request costs at most
   * one Horizon read however many accounts carry the sender as a signer.
   */
  async function boundPayment(q: Quote, input: ConfirmInput, mode: 'presigned' | 'balance') {
    let bound;
    try {
      let paymentAccount: string;
      try {
        paymentAccount = signedSourceAccount(input.signedXdr, deps.networkPassphrase);
      } catch {
        throw new UnboundTransactionError('not a transaction envelope for this network');
      }
      bound = assertBoundPayment(
        input.signedXdr,
        { sender: input.sender, paymentAccount, recipient: input.recipient, dest: q.dest, sendMax: q.maxSend, path: q.path },
        deps.networkPassphrase,
        nowSec(),
        mode,
      );
    } catch (e) {
      if (e instanceof UnboundTransactionError) throw E.unbound(e.message);
      throw e;
    }
    const source = bound.sequenceAccount;
    if (source === input.sender || !(await gateway.isPaymentAccountOf(source, input.sender))) {
      throw E.unbound(NOT_PAYMENT_ACCOUNT);
    }
    return bound;
  }

  async function createSigned(base: Quote, input: ConfirmInput, supersedesId: string | null): Promise<Payment> {
    const q: Quote = input.anchorQuote
      ? { ...base, anchorQuoteId: input.anchorQuote.id, anchorQuoteExpiresAt: input.anchorQuote.expiresAt }
      : base;
    const bound = await boundPayment(q, input, 'presigned');
    if (!(await gateway.accountTrusts(input.recipient, q.dest.asset))) throw E.recipientNotReady();
    // A blob that already landed can never be settled by a new deposit: refuse before cash-in.
    if ((await gateway.getTransaction(bound.hash)).status !== 'NOT_FOUND') throw E.duplicateTransaction();

    // One pending payment per sender: one already being settled blocks a new one; one still waiting
    // for cash-in is superseded, so Corra never submits it. Superseding is a ledger rule, not a chain
    // one: two blobs in the same slot of the payment account's window can never both land, but a
    // superseded blob in another slot stays valid until its maxTime, and anyone holding it can
    // fee-bump it.
    const pending = await store.listBySender(input.sender, ['SIGNED', 'CASH_IN', 'ONCHAIN']);
    if (pending.some((o) => o.state !== 'SIGNED')) throw E.paymentInProgress();

    const t = now();
    let payment: Payment | undefined;
    for (let attempt = 0; !payment; attempt++) {
      const p: Payment = {
        id: newId('pmt'),
        publicId: publicId(),
        kind: 'cash_in',
        senderAccount: input.sender,
        recipientAccount: input.recipient,
        corridor: q.corridor,
        quote: q,
        state: 'SIGNED',
        legs: [{ kind: 'cash_in', status: 'PENDING', amount: q.maxSend, anchorId: deps.anchorId }],
        idemKey: input.idemKey,
        signedXdr: input.signedXdr,
        innerTxHash: bound.hash,
        maxTime: bound.maxTime,
        supersedesId,
        createdAt: t,
        updatedAt: t,
      };
      try {
        const r = await store.createPayment(p, [
          { type: 'QUOTED', from: null, to: 'QUOTED', data: { quoteId: q.id } },
          { type: 'SIGNED', from: 'QUOTED', to: 'SIGNED', data: { innerTxHash: bound.hash, maxTime: bound.maxTime } },
        ]);
        // A concurrent request with the same key won: it is a replay only if it is the same request.
        payment = r.created ? r.payment : replayOf(r.payment, q.id, input);
      } catch (e) {
        if (!(e instanceof SagaError && e.code === 'PUBLIC_ID_TAKEN') || attempt >= 3) throw e;
      }
    }

    for (const old of pending) {
      if (old.id === payment.id) continue;
      await expire(old, 'superseded by a newer payment', { supersededBy: payment.id });
    }
    return payment;
  }

  /**
   * A payment from the sender's balance: the blob is the payment account's next transaction and the money
   * is already in the account, so it is created directly in CASH_IN (one write, three events) and
   * submitted right away. Every refusal happens before any row exists.
   */
  /**
   * A request racing another with the same idempotency key may find the winner's effects (its
   * in-flight row, its landed transaction, a unique index) before the winner's row by key: any
   * refusal is re-checked against the key, so a retry still yields the same result.
   */
  async function createBalance(q: Quote, input: ConfirmInput, supersedesId: string | null): Promise<Payment> {
    try {
      return await createBalanceOnce(q, input, supersedesId);
    } catch (e) {
      if (!(e instanceof SagaError)) throw e;
      const won = await store.getPaymentByIdemKey(input.idemKey);
      if (won) return replayOf(won, q.id, input);
      throw e;
    }
  }

  async function createBalanceOnce(q: Quote, input: ConfirmInput, supersedesId: string | null): Promise<Payment> {
    const bound = await boundPayment(q, input, 'balance');
    if (!(await gateway.accountTrusts(input.recipient, q.dest.asset))) throw E.recipientNotReady();
    if ((await gateway.getTransaction(bound.hash)).status !== 'NOT_FOUND') throw E.duplicateTransaction();
    const pending = await store.listBySender(input.sender, ['SIGNED', 'CASH_IN', 'ONCHAIN']);
    // Read after the pending list: a winner with this key seen there is seen here too, and a
    // replay never spends a rate-limit token.
    const won = await store.getPaymentByIdemKey(input.idemKey);
    if (won) return replayOf(won, q.id, input);
    if (pending.some((o) => o.state !== 'SIGNED')) throw E.paymentInProgress();
    // A SIGNED pre-signed blob (payment account sequence + 100, minSeqNum at the sequence it was
    // signed at) stays valid after this one lands at sequence + 1, so both could land: refused
    // until it is credited or expires (a new /confirm only adds another SIGNED one).
    if (pending.length) throw E.signedPaymentWaiting();
    if (input.admit && !input.admit()) throw E.rateLimited();
    const bal = await gateway.accountBalance(input.sender, q.maxSend.asset);
    if (!bal || compare(bal, q.maxSend) < 0) throw E.insufficientBalance(bal, q.maxSend);
    // A stale blob would otherwise sit in CASH_IN, unlandable, until its maxTime passed.
    const cur = await gateway.accountSequence(bound.sequenceAccount);
    if (cur === null || BigInt(bound.sequence) !== cur + 1n) throw E.unbound("sequence is not the payment account's next");

    const t = now();
    for (let attempt = 0; ; attempt++) {
      const pid = publicId();
      const p: Payment = {
        id: newId('pmt'),
        publicId: pid,
        kind: 'balance',
        senderAccount: input.sender,
        recipientAccount: input.recipient,
        corridor: q.corridor,
        quote: q,
        state: 'CASH_IN',
        // A marker, not an anchor deposit: no anchorId, so it never meets the (anchor_id, external_ref) index.
        legs: [{ kind: 'cash_in', status: 'CONFIRMED', amount: q.maxSend, externalRef: `balance:${pid}` }],
        idemKey: input.idemKey,
        signedXdr: input.signedXdr,
        innerTxHash: bound.hash,
        maxTime: bound.maxTime,
        supersedesId,
        createdAt: t,
        updatedAt: t,
      };
      try {
        const { payment, created } = await store.createPayment(p, [
          { type: 'QUOTED', from: null, to: 'QUOTED', data: { quoteId: q.id } },
          { type: 'SIGNED', from: 'QUOTED', to: 'SIGNED', data: { innerTxHash: bound.hash, maxTime: bound.maxTime } },
          { type: 'CASH_IN', from: 'SIGNED', to: 'CASH_IN', data: { source: 'balance', balance: toDecimal(bal) } },
        ]);
        if (!created) return replayOf(payment, q.id, input);
        log({ evt: 'send.created', id: payment.id, publicId: payment.publicId, sender: input.sender });
        return payment;
      } catch (e) {
        if (!(e instanceof SagaError && e.code === 'PUBLIC_ID_TAKEN') || attempt >= 3) throw e;
      }
    }
  }

  async function liveQuote(quoteId: string) {
    const q = await store.getQuote(quoteId);
    if (!q) throw E.quoteNotFound();
    if (now() > q.expiresAt) throw E.quoteExpired();
    return q;
  }

  /** A replay must be the same request; the same key for a different one is refused. */
  function replayOf(existing: Payment, quoteId: string, input: ConfirmInput): Payment {
    const same = existing.quote.id === quoteId && existing.kind === (input.kind ?? 'cash_in') &&
      existing.senderAccount === input.sender && existing.recipientAccount === input.recipient;
    if (!same) throw E.idempotencyReused();
    return existing;
  }

  async function confirm(quoteId: string, input: ConfirmInput): Promise<Payment> {
    // A replay with the same idempotency key returns the same payment, even after the quote TTL.
    const existing = await store.getPaymentByIdemKey(input.idemKey);
    if (existing) return replayOf(existing, quoteId, input);
    const q = await liveQuote(quoteId);
    return (input.kind ?? 'cash_in') === 'balance' ? createBalance(q, input, null) : createSigned(q, input, null);
  }

  async function resign(
    supersedesId: string, quoteId: string, signedXdr: string, idemKey: string, anchorQuote?: AnchorQuote, admit?: () => boolean,
  ) {
    const old = await store.getPayment(supersedesId);
    if (!old) throw E.paymentNotFound();
    const input = { sender: old.senderAccount, recipient: old.recipientAccount, signedXdr, idemKey, anchorQuote, kind: old.kind, admit };
    const existing = await store.getPaymentByIdemKey(idemKey);
    if (existing) return replayOf(existing, quoteId, input);
    if (old.state !== 'EXPIRED' && old.state !== 'CAP_EXCEEDED' && old.state !== 'FAILED') throw E.notResignable();
    const q = await liveQuote(quoteId);
    return old.kind === 'balance' ? createBalance(q, input, old.id) : createSigned(q, input, old.id);
  }

  async function linkCashIn(paymentId: string, ref: string) {
    const p = await store.getPayment(paymentId);
    if (!p) throw E.paymentNotFound();
    const leg = p.legs.find((l) => l.kind === 'cash_in');
    if (leg?.externalRef === ref) return;
    if (leg?.externalRef || isTerminal(p.state)) throw E.cashInAlreadyLinked();
    await store.linkCashIn(p.id, deps.anchorId, ref);
  }

  /** SEP-24 callback (signature already verified by the API). A trigger, never an authority. */
  async function onCashIn(ev: Sep24Callback): Promise<Payment | null> {
    const p = await store.findPaymentByCashInRef(deps.anchorId, ev.ref);
    if (!p) return null;
    return advance(p.id);
  }

  /** Advances a payment from chain state only. Safe to call any number of times. */
  function advance(paymentId: string): Promise<Payment> {
    const running = inflight.get(paymentId);
    if (running) return running;
    const run = step(paymentId).finally(() => inflight.delete(paymentId));
    inflight.set(paymentId, run);
    return run;
  }

  const pastDeadline = (p: Payment) => nowSec() >= p.maxTime + EXPIRY_GRACE_SEC;

  async function step(paymentId: string): Promise<Payment> {
    let p = await store.getPayment(paymentId);
    if (!p) throw E.paymentNotFound();
    if (isTerminal(p.state)) return p;

    // The chain outranks the ledger: whoever submitted the signed blob (us, a concurrent
    // process, or the sender, who holds it too), a landed transaction decides the outcome.
    const landed = await gateway.getTransaction(p.innerTxHash);
    if (landed.status !== 'NOT_FOUND') {
      return settle(p, landed.status === 'SUCCESS' ? 'success' : outcomeOf(landed.codes), landed.hash ?? p.innerTxHash, landed.codes, landed.ledger);
    }

    if (p.state === 'SIGNED') {
      if (nowSec() >= p.maxTime) {
        if (!pastDeadline(p)) return p;
        return (await expire(p, 'maxTime passed before cash-in')) ?? reload(paymentId);
      }
      // Dead before the cash-in: say so now, not after the user has paid in.
      if (await sequenceLeftWindow(p)) return (await expire(p, SEQUENCE_GONE)) ?? reload(paymentId);
      const dep = await cashInFor(p);
      if (!dep || compare(dep.amount, p.quote.maxSend) < 0) return p;
      const moved = await move(p, 'CASH_IN', { legs: [{ kind: 'cash_in', status: 'CONFIRMED', txHash: dep.hash }] },
        { depositTx: dep.hash });
      if (!moved) return reload(paymentId);
      p = moved;
    }

    if (p.state === 'ONCHAIN') return p; // only written once the transaction is known to have landed
    if (pastDeadline(p)) return (await closeUnlanded(p)) ?? reload(paymentId);
    if (nowSec() >= p.maxTime || !p.signedXdr) return p;

    const out = await gateway.submitPayment(p.signedXdr);
    if (out.kind === 'success') return settle(p, 'success', out.hash, undefined, out.ledger);
    if ((out.kind === 'cap_exceeded' || out.kind === 'failed') && out.hash) {
      const code = firstOpCode(out.codes);
      return settle(p, out.kind === 'cap_exceeded' ? 'cap_exceeded' : outcomeOf(code), out.hash, code);
    }
    if (out.kind === 'bad_seq' && (await sequenceLeftWindow(p))) {
      return (await expire(p, SEQUENCE_GONE)) ?? reload(paymentId);
    }
    // expired, bad_seq, pending (a submission timeout) or a transient rejection: nothing landed. Retry
    // the same blob until the deadline, then expire after confirming once more that nothing landed (a
    // concurrent submission may have won).
    return p;
  }

  /**
   * True once the account whose sequence the signed payment consumes (its transaction source: the
   * payment account, or the sender for a blob signed before the payment-account fix) has used that
   * sequence number, or no longer exists (the sender merged it): the payment can never land.
   * expire() still takes a last look at the chain, in case it was this very payment that used it.
   */
  /** When this process first saw a payment's sequence used up (per payment id). */
  const seqGoneSince = new Map<string, number>();

  async function sequenceLeftWindow(p: Payment): Promise<boolean> {
    if (!p.signedXdr) return false;
    const current = await gateway.accountSequence(signedSourceAccount(p.signedXdr, deps.networkPassphrase));
    if (current !== null && current < signedSequence(p.signedXdr, deps.networkPassphrase)) {
      seqGoneSince.delete(p.id);
      return false;
    }
    // Horizon nodes can disagree for a moment (one sees the sequence used, another not yet the
    // transaction that used it), so the same grace as the maxTime expiry applies.
    const since = seqGoneSince.get(p.id) ?? now();
    seqGoneSince.set(p.id, since);
    if (now() - since < EXPIRY_GRACE_SEC * 1000) return false;
    seqGoneSince.delete(p.id);
    return true;
  }

  /**
   * Only deposits carrying the SEP-24 memo of this payment count, so a deposit meant for another
   * pending payment of the same sender can never settle this one. A re-sign also counts the
   * deposits of the payments it replaces: none of them landed, so that money is still in the
   * sender's account, and a re-sign must not make the user pay in twice.
   */
  async function cashInFor(p: Payment): Promise<Deposit | null> {
    let total: Deposit | null = null;
    let cur: Payment | null = p;
    for (let depth = 0; cur && depth < MAX_RESIGN_CHAIN; depth++) {
      const dep = await gateway.findDeposit({
        account: p.senderAccount,
        from: deps.anchorDistribution,
        asset: p.quote.maxSend.asset,
        since: cur.createdAt - 60_000,
        memo: await cashInMemo(cur.id),
      });
      if (dep) total = total ? { ...(total.at >= dep.at ? total : dep), amount: add(total.amount, dep.amount) } : dep;
      cur = cur.supersedesId ? await store.getPayment(cur.supersedesId) : null;
      // An ancestor that is not a terminal failure (CREDITED or still pending) spent or holds its own money.
      if (cur && cur.state !== 'EXPIRED' && cur.state !== 'CAP_EXCEEDED' && cur.state !== 'FAILED') break;
      // The ledger can be wrong about an EXPIRED ancestor; the chain is not. If its blob landed,
      // its deposit was spent and must not pay for this payment too.
      if (cur && cur.state === 'EXPIRED' && (await gateway.getTransaction(cur.innerTxHash)).status === 'SUCCESS') break;
    }
    return total;
  }

  async function settle(p: Payment, outcome: Outcome, hash: string, codes: string | undefined, ledger?: number): Promise<Payment> {
    const at = ledger === undefined ? {} : { ledger };
    let cur = p;
    if (cur.state === 'SIGNED') {
      // The blob landed without a matched anchor deposit (e.g. the sender submitted it).
      const moved = await move(cur, 'CASH_IN', { legs: [{ kind: 'cash_in', status: 'FAILED' }] },
        { note: 'transaction landed before any matched cash-in' });
      if (!moved) return reload(cur.id);
      cur = moved;
    }
    if (cur.state === 'CASH_IN') {
      const moved = await move(cur, 'ONCHAIN',
        { legs: [{ kind: 'onchain', status: 'PENDING', amount: cur.quote.dest, txHash: hash }] }, { txHash: hash, ...at });
      if (!moved) return reload(cur.id);
      cur = moved;
    }
    if (outcome === 'success') {
      // CREDITED: the onchain leg landed; the destination amount is in the recipient's own account.
      // The cash-out is recorded later on the same leg (cash-out.ts), never as a payment state.
      const done = await move(cur, 'CREDITED', {
        signedXdr: null,
        legs: [
          { kind: 'onchain', status: 'CONFIRMED', txHash: hash },
          { kind: 'cash_out', status: 'PENDING', amount: cur.quote.dest, anchorId: deps.anchorId },
        ],
      }, { txHash: hash, ...at });
      if (done) settled(done, 'send.settled', ledger);
      return done ?? reload(cur.id);
    }
    const to: PaymentState = outcome === 'cap_exceeded' ? 'CAP_EXCEEDED' : 'FAILED';
    const done = await move(cur, to,
      { signedXdr: null, legs: [{ kind: 'onchain', status: 'FAILED', txHash: hash }] },
      { txHash: hash, ...at, codes: codes ?? null });
    if (done) settled(done, 'send.failed', ledger, codes);
    return done ?? reload(cur.id);
  }

  function settled(p: Payment, evt: string, ledger?: number, codes?: string) {
    if (p.kind === 'balance') log({ evt, id: p.id, publicId: p.publicId, ledger, codes });
  }

  /**
   * A cashed-in payment whose blob did not land by maxTime. Since core 30 a strict-receive that
   * would fail op_over_source_max is not included at all (Horizon answers 504, the transaction never
   * lands), so when the route now costs more than the signed sendMax (quote.maxSend, bound at
   * confirm) the user hears that the price moved past the cap: CAP_EXCEEDED. Otherwise EXPIRED.
   */
  async function closeUnlanded(p: Payment) {
    const route = await gateway.findStrictReceivePath({ sourceAsset: p.quote.maxSend.asset, dest: p.quote.dest });
    if (route && compare(route.source, p.quote.maxSend) > 0) {
      return expire(p, 'the route cost passed the signed cap before the payment landed',
        { cost: toDecimal(route.source), sendMax: toDecimal(p.quote.maxSend) }, 'CAP_EXCEEDED');
    }
    return expire(p, 'maxTime passed before the payment landed');
  }

  async function expire(p: Payment, reason: string, extra: Record<string, unknown> = {}, to: 'EXPIRED' | 'CAP_EXCEEDED' = 'EXPIRED') {
    // Last look at the chain before calling it dead.
    const landed = await gateway.getTransaction(p.innerTxHash);
    if (landed.status !== 'NOT_FOUND') {
      return settle(p, landed.status === 'SUCCESS' ? 'success' : outcomeOf(landed.codes), landed.hash ?? p.innerTxHash, landed.codes, landed.ledger);
    }
    return move(p, to, { signedXdr: null, legs: [{ kind: 'cash_in', status: p.state === 'SIGNED' ? 'FAILED' : 'CONFIRMED' }] },
      { reason, ...extra });
  }

  async function reload(id: string) {
    const p = await store.getPayment(id);
    if (!p) throw E.paymentNotFound();
    return p;
  }

  let reconciling = false;

  /** Advances every pending payment idle for at least `idleMs`. Returns how many changed state. */
  async function reconcileAll(idleMs = 30_000): Promise<number> {
    if (reconciling) return 0; // a slow pass must not stack passes on top of itself
    reconciling = true;
    try {
      const pending = await store.listPending(idleMs, now());
      let changed = 0;
      for (const p of pending) {
        try {
          const after = await withTimeout(advance(p.id), 30_000);
          if (after.state !== p.state) changed++;
        } catch (e) {
          console.error(`reconcile ${p.id} failed:`, e);
        }
      }
      return changed;
    } finally {
      reconciling = false;
    }
  }

  return {
    quote,
    confirm,
    resign,
    linkCashIn,
    onCashIn,
    reconcile: advance,
    reconcileAll,
    getPayment: reload,
    findByIdemKey: (idemKey: string) => store.getPaymentByIdemKey(idemKey),
    listPayments: (account: string, role: 'sender' | 'recipient', limit: number) => store.listByAccount(account, role, limit),
    events: (id: string) => store.events(id),
    isTerminal,
  };
}

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

export type Saga = ReturnType<typeof createSaga>;
export type { Corridor };
