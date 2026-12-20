/** What the wallet will be asked to sign, worked out from the setup steps. */
export interface SigningStep {
  id: string;
  title: string;
  by: 'wallet' | 'service' | 'friendbot';
}

export interface SigningSummary {
  /** Titles of the steps the wallet signs, in order. */
  wallet: string[];
  /** Steps the AegisFi testnet service does with its own keys (no signature from you). */
  service: string[];
  /** Steps friendbot does (testnet XLM). */
  friendbot: string[];
  /** One line saying what the signatures add up to. */
  headline: string;
}

export function signingSummary(steps: readonly SigningStep[], done: ReadonlySet<string> = new Set()): SigningSummary {
  const open = steps.filter((s) => !done.has(s.id));
  const title = (s: SigningStep) => s.title;
  const pick = (by: SigningStep['by']) => open.filter((s) => s.by === by).map(title);
  const wallet = pick('wallet');
  const n = wallet.length;
  return {
    wallet,
    service: pick('service'),
    friendbot: pick('friendbot'),
    headline: n === 0 ? 'Nothing is left for your wallet to sign.' : `Your wallet will be asked to sign ${n} transaction${n === 1 ? '' : 's'}, one at a time.`,
  };
}
