/**
 * Drives the Deliverable 1 mechanics end to end on testnet, with keypairs standing in for
 * Freighter. Prints every transaction hash so the run is verifiable on stellar.expert.
 *
 *   1. sponsored setup: sender and recipient created with 0 XLM, trustlines sponsored (CAP-33);
 *      the sender's payment account (0 XLM, master weight 0, the sender its only signer) in its
 *      own sponsored transaction, signed by a throwaway key
 *   2. sender signs the strict-receive payment BEFORE holding any TESTMXN; the payment account
 *      is the transaction source, the sender the operation source and only signer
 *   3. simulated cash-in credits the sender, confirmed from chain state
 *   4. the signed blob is fee-bumped (CAP-15) and submitted: recipient credited; on chain the
 *      transaction source is the payment account, the operation source the sender, both hold 0 XLM,
 *      and a second sender-signed blob at the same payment-account sequence is refused (tx_bad_seq)
 *   5. failure paths: sendMax too low -> cap exceeded (or, since stellar-core 30, not included: a
 *      504 and the transaction never lands while the route costs more than sendMax); maxTime passed -> expired
 *
 * Usage: pnpm onchain-check
 */
import * as S from '@stellar/stellar-sdk';
import { readFileSync } from 'node:fs';
import { compare, fiatAsset, fromDecimal, TESTNET, toDecimal, withSlippage, type Money } from '../packages/shared/src';
import {
  assertBoundPayment,
  buildPaymentAccountSetup,
  buildSponsoredSetup,
  buildStrictReceive,
  createHorizonGateway,
  createSponsor,
} from '../packages/stellar/src';

const env = Object.fromEntries(
  readFileSync('.env.testnet', 'utf8')
    .split('\n')
    .filter((l) => l.includes('=') && !l.startsWith('#'))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);

const NP = TESTNET.networkPassphrase;
const horizon = new S.Horizon.Server(TESTNET.horizonUrl);
const sponsor = createSponsor(env.FEE_SPONSOR_SECRET, NP, { trustIssuer: TESTNET.corridorIssuer, trustCodes: ['TESTMXN', 'TESTPHP'] });
const gateway = createHorizonGateway({ horizonUrl: TESTNET.horizonUrl, networkPassphrase: NP, sponsor });
const anchor = S.Keypair.fromSecret(env.ANCHOR_DISTRIBUTION_SECRET);
const MXN = fiatAsset('MXN');
const PHP = fiatAsset('PHP');
const now = () => Math.floor(Date.now() / 1000);
const link = (h?: string) => (h ? `https://stellar.expert/explorer/testnet/tx/${h}` : '(no hash)');

async function submitXdr(xdr: string) {
  try {
    return await horizon.submitTransaction(S.TransactionBuilder.fromXDR(xdr, NP));
  } catch (e: any) {
    throw new Error(JSON.stringify(e?.response?.data?.extras?.result_codes ?? e.message));
  }
}

async function sponsoredSetup(user: S.Keypair, trust: typeof MXN) {
  const sp = await horizon.loadAccount(sponsor.publicKey);
  const tx = buildSponsoredSetup({
    networkPassphrase: NP, sponsor: sponsor.publicKey, sponsorSequence: sp.sequence,
    account: user.publicKey(), accountExists: false, trust: [trust], now: now(),
  });
  const bySponsor = S.TransactionBuilder.fromXDR(sponsor.signSetup(tx.toXDR()), NP) as S.Transaction;
  bySponsor.sign(user); // Freighter in the app
  return (await submitXdr(bySponsor.toXDR())).hash;
}

/** The sender's payment account, as the app makes it: a throwaway key signs its creation and ends at weight 0. */
async function paymentAccountSetup(sender: S.Keypair) {
  const z = S.Keypair.random();
  const sp = await horizon.loadAccount(sponsor.publicKey);
  const tx = buildPaymentAccountSetup({
    networkPassphrase: NP, sponsor: sponsor.publicKey, sponsorSequence: sp.sequence, sender: sender.publicKey(), paymentAccount: z.publicKey(), now: now(),
  });
  const bySponsor = S.TransactionBuilder.fromXDR(sponsor.signSetup(tx.toXDR()), NP) as S.Transaction;
  bySponsor.sign(z); // the browser's throwaway key in the app
  return { paymentAccount: z.publicKey(), hash: (await submitXdr(bySponsor.toXDR())).hash };
}

const check = (ok: boolean, what: string) => {
  if (!ok) throw new Error(`check failed: ${what}`);
};

async function cashIn(to: string, amount: Money) {
  const a = await horizon.loadAccount(anchor.publicKey());
  const tx = new S.TransactionBuilder(a, { fee: '1000', networkPassphrase: NP })
    .addOperation(S.Operation.payment({ destination: to, asset: new S.Asset(MXN.code, MXN.issuer), amount: toDecimal(amount) }))
    .setTimeout(60).build();
  tx.sign(anchor);
  return (await submitXdr(tx.toXDR())).hash;
}

async function signPayment(sender: S.Keypair, z: string, recipient: string, dest: Money, sendMax: Money, path: typeof MXN[], ttlNow = now(), ttlSec?: number,
  paymentSequence?: string) {
  const tx = buildStrictReceive({
    networkPassphrase: NP, sender: sender.publicKey(), paymentAccount: z, paymentSequence: paymentSequence ?? (await horizon.loadAccount(z)).sequence,
    recipient, dest, sendMax, path, now: ttlNow, ttlSec,
  });
  tx.sign(sender); // Freighter in the app
  return tx.toXDR();
}

const balance = async (id: string, code: string) => {
  const a = await horizon.loadAccount(id);
  const b = a.balances.find((x: any) => (code === 'XLM' ? x.asset_type === 'native' : x.asset_code === code));
  return b ? b.balance : 'none';
};

async function main() {
  const sender = S.Keypair.random();
  const recipient = S.Keypair.random();
  console.log(`sender    ${sender.publicKey()}\nrecipient ${recipient.publicKey()}\n`);

  console.log('1. sponsored setup (accounts created with 0 XLM)');
  const pa = await paymentAccountSetup(sender);
  const z = pa.paymentAccount;
  console.log(`   payment   ${link(pa.hash)}\n             ${z} (master weight 0, sole signer = the sender)`);
  console.log(`   sender    ${link(await sponsoredSetup(sender, MXN))}`);
  console.log(`   recipient ${link(await sponsoredSetup(recipient, PHP))}`);
  console.log(`   sender XLM balance: ${await balance(sender.publicKey(), 'XLM')}, payment account XLM balance: ${await balance(z, 'XLM')}`);

  console.log('\n2. quote + sign before cash-in');
  const dest = fromDecimal(PHP, '1000');
  const route = await gateway.findStrictReceivePath({ sourceAsset: MXN, dest });
  if (!route) throw new Error('no route');
  const sendMax = withSlippage(route.source, 150);
  console.log(`   route TESTMXN -> ${route.path.map((p) => p.code).join(' -> ')} -> TESTPHP, cost ${toDecimal(route.source)}, sendMax ${toDecimal(sendMax)}`);
  const zSequence = (await horizon.loadAccount(z)).sequence;
  const signed = await signPayment(sender, z, recipient.publicKey(), dest, sendMax, route.path, now(), undefined, zSequence);
  const bound = assertBoundPayment(signed, { sender: sender.publicKey(), paymentAccount: z, recipient: recipient.publicKey(), dest, sendMax, path: route.path }, NP, now());
  console.log(`   signed, bound check passed. sender TESTMXN balance now: ${await balance(sender.publicKey(), 'TESTMXN')}`);
  console.log(`   minSeqNum ${bound.minSequence}, seq ${bound.sequence}, maxTime ${new Date(bound.maxTime * 1000).toISOString()}`);

  console.log('\n3. cash-in, confirmed from chain state');
  const since = Date.now() - 5000;
  console.log(`   anchor -> sender ${link(await cashIn(sender.publicKey(), sendMax))}`);
  const dep = await gateway.findDeposit({ account: sender.publicKey(), from: anchor.publicKey(), asset: MXN, since });
  console.log(`   chain confirms deposit: ${dep ? toDecimal(dep.amount) + ' TESTMXN' : 'NOT FOUND'}`);
  if (!dep) throw new Error('deposit not visible on chain');

  console.log('\n4. submit the pre-signed blob, fee-bumped by the sponsor');
  const out = await gateway.submitPayment(signed);
  if (out.kind !== 'success') throw new Error(`payment failed: ${JSON.stringify(out)}`);
  console.log(`   ${link(out.hash)}`);
  console.log(`   recipient TESTPHP: ${await balance(recipient.publicKey(), 'TESTPHP')}   sender XLM: ${await balance(sender.publicKey(), 'XLM')}`);
  // (1) the shape on chain: transaction source = the payment account, operation source = the sender
  const landed: any = await horizon.transactions().transaction(bound.hash).call();
  const op: any = (await horizon.operations().forTransaction(bound.hash).call()).records[0];
  check(landed.source_account === z, `inner transaction source ${landed.source_account}, expected the payment account ${z}`);
  check(op.source_account === sender.publicKey(), `operation source ${op.source_account}, expected the sender`);
  check(landed.fee_account === sponsor.publicKey, `fee account ${landed.fee_account}, expected the sponsor`);
  console.log(`   on chain: transaction source = payment account, operation source = sender, fee paid by ${landed.fee_account} (sponsor)`);
  // (2) the sender and its payment account both hold 0 XLM after paying
  const [senderXlm, zXlm] = [await balance(sender.publicKey(), 'XLM'), await balance(z, 'XLM')];
  check(Number(senderXlm) === 0 && Number(zXlm) === 0, `XLM after paying: sender ${senderXlm}, payment account ${zXlm}`);
  console.log(`   sender XLM ${senderXlm}, payment account XLM ${zXlm}`);
  // (3) J4: a second sender-signed blob at the same payment-account sequence can never land too
  await cashIn(sender.publicKey(), sendMax);
  const twin = await signPayment(sender, z, recipient.publicKey(), dest, sendMax, route.path, now(), 25 * 60, zSequence);
  check(twin !== signed, 'the twin is another blob');
  const dup = await gateway.submitPayment(twin);
  const dupCode = (dup as any).codes?.inner_transaction ?? (dup as any).codes?.transaction;
  console.log(`   a second blob at the same sequence: ${dup.kind} ${JSON.stringify((dup as any).codes)}`);
  check(dup.kind === 'bad_seq' && dupCode === 'tx_bad_seq', `expected tx_bad_seq, got ${dup.kind} ${JSON.stringify((dup as any).codes)}`);

  console.log('\n5a. cap exceeded: sendMax below the real cost');
  const lowCap = fromDecimal(MXN, toDecimal({ asset: MXN, raw: route.source.raw / 2n }));
  const capBlob = await signPayment(sender, z, recipient.publicKey(), dest, lowCap, route.path);
  await cashIn(sender.publicKey(), lowCap);
  const recipientBefore = await balance(recipient.publicKey(), 'TESTPHP');
  const capStarted = Date.now();
  const cap = await gateway.submitPayment(capBlob);
  console.log(`   outcome: ${cap.kind} after ${((Date.now() - capStarted) / 1000).toFixed(1)} s ${'hash' in cap ? link(cap.hash) : ''}`);
  console.log(`   codes: ${JSON.stringify((cap as any).codes)}`);
  if (cap.kind === 'cap_exceeded') {
    console.log('   old network behaviour: included in a ledger as a failed transaction (op_over_source_max)');
  } else if (cap.kind === 'pending') {
    // stellar-core 30: a transaction that would fail is not included; Horizon answers 504 and it never lands.
    const capHash = Buffer.from(S.TransactionBuilder.fromXDR(capBlob, NP).hash()).toString('hex');
    const onChain = (await gateway.getTransaction(capHash)).status;
    check(onChain === 'NOT_FOUND', `the low-cap transaction is on Horizon (${onChain})`);
    const nowRoute = await gateway.findStrictReceivePath({ sourceAsset: MXN, dest });
    check(!!nowRoute && compare(nowRoute.source, lowCap) > 0,
      `current path cost ${nowRoute ? toDecimal(nowRoute.source) : 'none'} is not above sendMax ${toDecimal(lowCap)}`);
    console.log('   new network behaviour (core 30): not included, Horizon timed out without result codes, the transaction is not on Horizon');
    console.log(`   current path cost ${toDecimal(nowRoute!.source)} > sendMax ${toDecimal(lowCap)}: the saga closes it CAP_EXCEEDED after maxTime`);
  } else {
    throw new Error(`expected cap_exceeded or pending, got ${cap.kind}`);
  }
  const recipientAfter = await balance(recipient.publicKey(), 'TESTPHP');
  check(recipientAfter === recipientBefore, `recipient TESTPHP changed: ${recipientBefore} -> ${recipientAfter}`);
  console.log(`   recipient TESTPHP unchanged: ${recipientAfter}`);

  console.log('\n5b. expired: maxTime already passed');
  const oldBlob = await signPayment(sender, z, recipient.publicKey(), dest, sendMax, route.path, now() - 120, 60);
  const exp = await gateway.submitPayment(oldBlob);
  console.log(`   outcome: ${exp.kind}  codes: ${JSON.stringify((exp as any).codes)}`);
  if (exp.kind !== 'expired') throw new Error('expected expired');

  console.log('\nALL CHECKS PASSED');
}

main().catch((e) => {
  console.error('\nFAILED:', e.message ?? e);
  process.exit(1);
});
