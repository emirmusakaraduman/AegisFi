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

/** Turkish step titles by step id; a step without one keeps its English title. */
export const STEP_TITLES_TR: Record<string, string> = {
  fund: 'Hesabını test ağı XLM\'i ile doldur',
  deploy: 'Havuzu kur: oracle = AegisFi adaptörü, admin sensin',
  'queue-usdc': 'USDC rezervini kuyruğa al',
  'set-usdc': 'USDC rezervini ayarla',
  'queue-rwa': 'RWA rezervini kuyruğa al',
  'set-rwa': 'RWA rezervini ayarla',
  'fund-lp': 'Backstop için BLND:USDC LP tokenleri al',
  deposit: 'LP\'yi backstop\'a yatır (etkinleşme eşiği)',
  authorize: 'İhraççı havuzun RWA tutmasına izin verir',
  activate: 'Havuzu etkinleştir',
};

export function signingSummary(steps: readonly SigningStep[], done: ReadonlySet<string> = new Set(), lang: 'en' | 'tr' = 'en'): SigningSummary {
  const open = steps.filter((s) => !done.has(s.id));
  const title = (s: SigningStep) => (lang === 'tr' ? (STEP_TITLES_TR[s.id] ?? s.title) : s.title);
  const pick = (by: SigningStep['by']) => open.filter((s) => s.by === by).map(title);
  const wallet = pick('wallet');
  const n = wallet.length;
  return {
    wallet,
    service: pick('service'),
    friendbot: pick('friendbot'),
    headline:
      lang === 'tr'
        ? n === 0
          ? 'Cüzdanının imzalayacağı bir şey kalmadı.'
          : `Cüzdanından ${n} işlemi tek tek imzalaması istenecek.`
        : n === 0
          ? 'Nothing is left for your wallet to sign.'
          : `Your wallet will be asked to sign ${n} transaction${n === 1 ? '' : 's'}, one at a time.`,
  };
}
