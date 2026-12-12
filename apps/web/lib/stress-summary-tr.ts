/**
 * Turkish for the stress-test summary (lib/stress-summary.ts). The summary text
 * is built from results, so each sentence is matched by its English shape and
 * rewritten with the same numbers. A sentence with no entry stays English, and
 * the test in test/stress-summary-tr.test.ts fails when a scenario's text has none.
 */
import type { Label, SummaryRow } from './stress-summary.ts';

const EXACT: Record<string, string> = {
  // scenario names
  'YieldBlox replay (22 Feb 2026)': 'YieldBlox yeniden oynatımı (22 Şubat 2026)',
  'Price pushed 10× and 100× in one trade': 'Fiyat tek işlemde 10× ve 100× itilir',
  'Pumping the price to stop liquidations': 'Likidasyonları durdurmak için fiyatı şişirmek',
  'Price held far above the limit for 3 hours': 'Fiyat limitin çok üstünde 3 saat tutulur',
  'Price pushed 25% down for a moment': 'Fiyat bir anlığına %25 aşağı itilir',
  'Price held just under the upper limit': 'Fiyat üst limitin hemen altında tutulur',
  'One 50% dip, then the price held up': 'Bir kez %50 dip, sonra fiyat tutulur',
  'A stolen reference-price key cuts the token’s price': 'Çalınan bir referans fiyat anahtarı tokenin fiyatını keser',
  'A stolen reference-price key cuts the USDC price': 'Çalınan bir referans fiyat anahtarı USDC fiyatını keser',
  'Price pushed 30% down against the NAV feed': 'Fiyat NAV akışına karşı %30 aşağı itilir',
  'Price falls 5%, 15% and 30%': 'Fiyat %5, %15 ve %30 düşer',
  'Market liquidity falls 80%': 'Piyasa likiditesi %80 düşer',
  'NAV moves while the reference price is stale': 'Referans fiyat eskiyken NAV hareket eder',
  'NAV drifts for 30 days, then drops 3%': 'NAV 30 gün kayar, sonra %3 düşer',
  'A real 25% fall in one day': 'Bir günde gerçek %25 düşüş',
  'Forced sales push the price down further': 'Zorunlu satışlar fiyatı daha da aşağı iter',
  'Interest builds up for a year': 'Faiz bir yıl boyunca birikir',
  'How Blend liquidation auctions fill': 'Blend likidasyon müzayedeleri nasıl dolar',
  'The issuer freezes the token': 'İhraççı tokeni dondurur',
  'The backstop loses value': 'Backstop değer kaybeder',
  'The price feed goes silent for 6 hours': 'Fiyat akışı 6 saat susar',
  'The price feed is silent, a standby price answers': 'Fiyat akışı susar, yedek fiyat yanıt verir',
  'A real 30% fall, with a wrong NAV feed': 'Yanlış bir NAV akışıyla gerçek %30 düşüş',
  // baseline notes
  'before the dip-pinning safeguard': 'dip sabitleme korumasından önce',
  'before the live-price check on cuts': 'kesintilerde canlı fiyat kontrolünden önce',
  'before the fixed USDC price was locked': 'sabit USDC fiyatı kilitlenmeden önce',
  'before the NAV cross-check': 'NAV çapraz kontrolünden önce',
  'if the reference price is never updated': 'referans fiyat hiç güncellenmezse',
  'with the standby price off': 'yedek fiyat kapalıyken',
  'without the NAV cross-check': 'NAV çapraz kontrolü olmadan',
  // outcomes
  'Liquidation starts on time': 'Likidasyon zamanında başlar',
  'No price after the feed’s age limit': 'Akışın yaş limitinden sonra fiyat yok',
  'Old price keeps being used': 'Eski fiyat kullanılmaya devam eder',
  // groups
  Attacks: 'Saldırılar',
  'Market moves': 'Piyasa hareketleri',
  'Issuer risk': 'İhraççı riski',
  Operations: 'Operasyonlar',
  'Someone moves a price or a key on purpose.': 'Biri bir fiyatı ya da anahtarı bilerek oynatır.',
  'Prices, liquidity and interest move on their own.': 'Fiyatlar, likidite ve faiz kendiliğinden hareket eder.',
  'The token issuer acts, or the backstop is tested.': 'Token ihraççısı harekete geçer ya da backstop sınanır.',
  'A price feed goes quiet, late or wrong.': 'Bir fiyat akışı susar, gecikir ya da yanlış olur.',
  'Same as without the adapter, on purpose: AegisFi never holds back a real fall, so liquidations keep working.': 'Adaptörsüzle aynı, bilerek: AegisFi gerçek bir düşüşü asla tutmaz, böylece likidasyonlar çalışmaya devam eder.',
  'Not compared': 'Karşılaştırılmadı',
};

export const LABEL_TR: Record<Label, string> = { Protected: 'Korunuyor', 'Same by design': 'Tasarım gereği aynı', 'Known limit': 'Bilinen sınır', 'Model check': 'Model kontrolü' };

/** "45 min" → "45 dk", "2 h 5 min" → "2 sa 5 dk". */
const dur = (s: string): string => s.replace(/ min\b/g, ' dk').replace(/ h\b/g, ' sa');

const PATTERNS: [RegExp, (m: RegExpMatchArray) => string][] = [
  [/^Attacker borrows (.+)$/, (m) => `Saldırgan ${m[1]} borçlanır`],
  [/^Bad debt (.+)$/, (m) => `Kötü borç ${m[1]}`],
  [/^Borrowers lose (.+)$/, (m) => `Borçlular ${m[1]} kaybeder`],
  [/^Borrowing stays within B_max \((.+)\)$/, (m) => `Borçlanma B_max içinde kalır (${m[1]})`],
  [/^(.+) borrowers escape liquidation$/, (m) => `${m[1]} borçlu likidasyondan kaçar`],
  [/^(.+) borrowers underwater$/, (m) => `${m[1]} borçlu suyun altında`],
  [/^(.+) borrowers wrongly liquidatable$/, (m) => `${m[1]} borçlu yanlışlıkla likide edilebilir`],
  [/^(.+) underwater borrowers left$/, (m) => `${m[1]} suyun altındaki borçlu kaldı`],
  [/^(.+) underwater borrowers not liquidated$/, (m) => `${m[1]} suyun altındaki borçlu likide edilmedi`],
  [/^Dip price used for (.+)$/, (m) => `Dip fiyatı ${dur(m[1]!)} kullanıldı`],
  [/^Liquidation starts (.+) late$/, (m) => `Likidasyon ${dur(m[1]!)} geç başlar`],
  [/^Liquidations stopped for (.+) \(worst case\)$/, (m) => `Likidasyonlar ${dur(m[1]!)} durdu (en kötü durum)`],
  [/^Liquidations stopped for (.+)$/, (m) => `Likidasyonlar ${dur(m[1]!)} durdu`],
  [/^Lowest health factor (.+)$/, (m) => `En düşük sağlık faktörü ${m[1]}`],
  [/^No price for (.+)$/, (m) => `${dur(m[1]!)} fiyat yok`],
  [/^Price answered for (.+)$/, (m) => `Fiyat ${dur(m[1]!)} yanıtlandı`],
  [/^ · holding the push costs (.+) per hour$/, (m) => ` · itişi tutmak saatte ${m[1]} tutar`],
];

/** The Turkish text for a summary sentence; the English one when no rule matches. */
export function tr(en: string): string {
  const hit = EXACT[en];
  if (hit !== undefined) return hit;
  for (const [re, f] of PATTERNS) {
    const m = en.match(re);
    if (m) return f(m);
  }
  return en;
}

/** True when `tr` knows the sentence. */
export const knows = (en: string): boolean => en in EXACT || PATTERNS.some(([re]) => re.test(en));

/** A summary row with every sentence in Turkish. */
export function rowInTurkish(r: SummaryRow): SummaryRow {
  return {
    ...r,
    name: tr(r.name),
    with: { ...r.with, text: tr(r.with.text) },
    without: r.without ? { ...r.without, text: tr(r.without.text) } : null,
    baselineNote: r.baselineNote ? tr(r.baselineNote) : null,
  };
}
