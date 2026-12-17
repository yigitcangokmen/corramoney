export type SubmitOutcome =
  | { kind: 'success'; hash: string; ledger: number }
  /** strict-receive cost exceeded sendMax: the tx landed as failed, nothing moved, the blob is spent. */
  | { kind: 'cap_exceeded'; hash?: string; codes: unknown }
  /** maxTime passed: never entered a ledger. */
  | { kind: 'expired'; codes: unknown }
  /** the sequence moved outside the minSeqNum window, or its account is gone (merged): permanently dead. */
  | { kind: 'bad_seq'; codes: unknown }
  | { kind: 'failed'; hash?: string; codes: unknown }
  /**
   * Submitted, outcome not known: Horizon timed out (504) without result codes and the transaction
   * is not on chain yet. Since core 30 a transaction that would fail (op_over_source_max) is not
   * included at all, so it may land later or never; the caller rechecks it, never calls it failed.
   */
  | { kind: 'pending'; hash: string };

type HorizonErrorData = {
  extras?: {
    hash?: string;
    result_codes?: { transaction?: string; inner_transaction?: string; operations?: string[] };
  };
};

/** Maps Horizon's submission error body to an outcome the saga can act on. */
export function classifySubmitError(data: HorizonErrorData | undefined): SubmitOutcome {
  const codes = data?.extras?.result_codes;
  const hash = data?.extras?.hash;
  const txCode = codes?.inner_transaction ?? codes?.transaction;
  const ops = codes?.operations ?? [];

  // A submission timeout names the hash but carries no result codes: not an outcome yet.
  if (!codes && hash) return { kind: 'pending', hash };
  if (ops.includes('op_over_source_max') || ops.includes('op_over_sendmax')) {
    return { kind: 'cap_exceeded', hash, codes };
  }
  if (txCode === 'tx_too_late') return { kind: 'expired', codes };
  if (txCode === 'tx_bad_seq' || txCode === 'tx_bad_minseq_age_or_gap' || txCode === 'tx_no_account') return { kind: 'bad_seq', codes };
  return { kind: 'failed', hash, codes };
}
