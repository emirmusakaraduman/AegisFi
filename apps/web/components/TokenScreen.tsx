'use client';
import { useState } from 'react';
import type { RiskCard } from '@aegisfi/analyzer';
import { useL } from '../lib/i18n.tsx';
import { errorText, get, post } from './api.ts';
import { num, pct, price, short, usd } from './format.ts';
import { Plain } from './Plain.tsx';
import { EmptyState, ErrorState, Skeleton, useAnnounce } from './states.tsx';

export interface TokenForm {
  network: 'mainnet' | 'testnet';
  asset: string;
  /** '' = let the analyzer suggest one from the issuer's stellar.toml. */
  assetClass: string;
  usesAegisAdapter: boolean;
  /** Unchecked means "not confirmed": sent as null, so an AUTH_REQUIRED token stays NEEDS_INPUT. */
  liquidatorAuthorizationPlanned: boolean;
}

/** The analyzer request: an unchecked liquidator box is "not declared" (null), never "planned". */
export function analyzeBody(form: TokenForm) {
  return { ...form, liquidatorAuthorizationPlanned: form.liquidatorAuthorizationPlanned || null };
}

const CLASS_HINT = 'Sets how the price band is built: NAV-priced or market-priced.';
const CLASS_HINT_TR = 'Fiyat bandının nasıl kurulacağını belirler: NAV\'a göre mi, piyasaya göre mi.';
const LIQUIDATOR_NOTE = "Without this, liquidators can't receive the collateral and bad debt can build up.";
const LIQUIDATOR_NOTE_TR = 'Bu olmadan likidatörler teminatı alamaz ve kötü borç birikebilir.';
const NETWORK_NOTE = 'Analysis uses live mainnet data; the pool is deployed on testnet with a mock copy of the token.';
const NETWORK_NOTE_TR = 'Analiz canlı mainnet verisini kullanır; havuz testnet\'e tokenin sahte bir kopyasıyla kurulur.';

/**
 * The asset class is the user's: a stellar.toml suggestion or the default must
 * be confirmed (or changed, which confirms it) before the parameters step.
 */
export function classConfirmed(card: RiskCard | null): boolean {
  return card?.assetClass.source === 'manual';
}

/** "5 Dec" from an ISO time (UTC). */
export function shortDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

/** The issuer's stellar.toml lists this exact code + issuer. */
function verifiedBySep1(card: RiskCard | null, asset: string | undefined): boolean {
  return !!card && card.sep1?.status === 'ok' && !!asset && (card.token.asset ?? card.input) === asset;
}

function Verified({ card }: { card: RiskCard }) {
  const L = useL();
  return (
    <span
      className="verified"
      title={L(`${card.sep1?.homeDomain ?? 'The issuer'}'s stellar.toml lists ${card.token.code ?? 'this token'} with this issuer. The issuer publishes that file itself: it ties the token to a web domain, it is not an independent check.`, `${card.sep1?.homeDomain ?? 'İhraççı'} stellar.toml dosyası ${card.token.code ?? 'bu token'} için bu ihraççıyı listeler. Dosyayı ihraççının kendisi yayımlar: tokeni bir web alan adına bağlar, bağımsız bir doğrulama değildir.`)}
    >
      {L(`✓ issuer-declared in ${card.sep1?.homeDomain ?? 'its'} stellar.toml`, `✓ ihraççı ${card.sep1?.homeDomain ?? 'kendi'} stellar.toml dosyasında bildirdi`)}
    </span>
  );
}

/** Mirrors ASSET_CLASSES in @aegisfi/analyzer (kept here so the analyzer is not bundled for the browser). */
export const ASSET_CLASSES = ['tokenized_treasury', 'money_market_fund', 'corporate_bond', 'real_estate', 'commodity', 'equity', 'stablecoin', 'other', 'unspecified'];

const PRESETS: { label: string; form: Partial<TokenForm> }[] = [
  { label: 'USTRY · Etherfuse (mainnet)', form: { network: 'mainnet', asset: 'USTRY:GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC', assetClass: '' } },
];

export function TokenScreen({
  form,
  setForm,
  card,
  setCard,
  onNext,
  savedCardAt,
  offline = false,
  restoreNote = null,
}: {
  form: TokenForm;
  setForm: (f: TokenForm) => void;
  card: RiskCard | null;
  setCard: (c: RiskCard | null, source?: 'live' | 'saved') => void;
  onNext: () => void;
  /** generatedAt of the committed USTRY card, for the offline button. */
  savedCardAt?: string | null | undefined;
  /** Horizon or RPC is unreachable: put the saved card forward. */
  offline?: boolean;
  /** Set when the saved card stands in for a live read that failed. */
  restoreNote?: string | null;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const announce = useAnnounce();
  const L = useL();
  const [lastRun, setLastRun] = useState<(() => Promise<RiskCard>) | null>(null);
  const run = async (fn: () => Promise<RiskCard>, source: 'live' | 'saved' = 'live') => {
    setBusy(true);
    setError(null);
    setLastRun(() => fn);
    announce(L('Analyzing the token', 'Token analiz ediliyor'));
    try {
      const c = await fn();
      setCard(c, source);
      announce(L(`Risk card ready: ${c.verdict.status.replaceAll('_', ' ').toLowerCase()}`, `Risk kartı hazır: ${c.verdict.status.replaceAll('_', ' ').toLowerCase()}`));
    } catch (e) {
      setError(errorText(e));
      announce(L('The analysis failed', 'Analiz başarısız oldu'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <div className="panel">
        <h2>{L('1 · Choose a token', '1 · Token seç')}</h2>
        <p className="muted">{L('The analyzer reads the issuer, the Stellar Asset Contract, order books, AMMs and the oracle price. It only reads; nothing is signed.', 'Analyzer ihraççıyı, Stellar Asset Contract\'ı, emir defterlerini, AMM\'leri ve oracle fiyatını okur. Yalnızca okur; hiçbir şey imzalanmaz.')}</p>
        <p className="note-line">{L(NETWORK_NOTE, NETWORK_NOTE_TR)}</p>
        <div className="form-grid">
          <label>
            {L('Network', 'Ağ')}
            <select value={form.network} onChange={(e) => {
                // A card read for another network no longer describes this input.
                setCard(null);
                setForm({ ...form, network: e.target.value as TokenForm['network'] });
              }}>
              <option value="mainnet">{L('Mainnet (read only)', 'Mainnet (salt okunur)')}</option>
              <option value="testnet">Testnet</option>
            </select>
          </label>
          <label className="wide">
            {L('Asset', 'Varlık')}
            <input
              value={form.asset}
              onChange={(e) => {
                setCard(null);
                setForm({ ...form, asset: e.target.value });
              }} placeholder={L('USTRY:G... or C...', 'USTRY:G... ya da C...')} spellCheck={false} />
          </label>
          <label>
            {L('Asset class', 'Varlık sınıfı')}
            <select value={form.assetClass} onChange={(e) => setForm({ ...form, assetClass: e.target.value })}>
              <option value="">{L('suggest from stellar.toml', 'stellar.toml\'dan öner')}</option>
              {ASSET_CLASSES.map((c) => (
                <option key={c} value={c}>
                  {c.replaceAll('_', ' ')}
                </option>
              ))}
            </select>
            <span className="field-hint">{L(CLASS_HINT, CLASS_HINT_TR)}</span>
          </label>
        </div>
        <div className="checks">
          <label className="check">
            <input id="in-adapter" type="checkbox" checked={form.usesAegisAdapter} onChange={(e) => setForm({ ...form, usesAegisAdapter: e.target.checked })} />
            {L('The pool prices this token through the AegisFi adapter', 'Havuz bu tokeni AegisFi adaptörü üzerinden fiyatlar')}
          </label>
        </div>
        <div className="row">
          {PRESETS.map((p) => (
            <span key={p.label} className="chip-row">
              <button type="button" className="chip" onClick={() => setForm({ ...form, ...p.form })}>
                {p.label}
              </button>
              {verifiedBySep1(card, p.form.asset) && card && <Verified card={card} />}
            </span>
          ))}
        </div>
        <div className="row actions">
          <button type="button" className={offline ? '' : 'primary'} disabled={busy} onClick={() => run(() => post<RiskCard>('/api/analyze', analyzeBody(form)))}>
            {busy ? L('Analyzing…', 'Analiz ediliyor…') : L('Analyze', 'Analiz et')}
          </button>
          <button type="button" className={offline ? 'primary' : ''} disabled={busy} onClick={() => run(() => get<RiskCard>('/api/example-card'), 'saved')} title={L('The USTRY mainnet card committed in packages/analyzer/examples', 'packages/analyzer/examples içinde kayıtlı USTRY mainnet kartı')}>
            {L('Use the saved USTRY card', 'Kayıtlı USTRY kartını kullan')} ({shortDate(savedCardAt) ? `${shortDate(savedCardAt)}, ` : ''}{L('offline', 'çevrimdışı')})
          </button>
        </div>
        {offline && !card && <p className="note-line">{L('Horizon or Soroban RPC could not be reached. Offline data is available: use the saved USTRY card.', 'Horizon ya da Soroban RPC\'ye ulaşılamadı. Çevrimdışı veri var: kayıtlı USTRY kartını kullan.')}</p>}
        {restoreNote && <p className="note-line" role="status">{restoreNote}</p>}
        {error && <ErrorState error={error} onRetry={lastRun ? () => run(lastRun) : undefined} />}
      </div>
      {busy && !card && <div className="panel"><Skeleton label={L('Analyzing the token', 'Token analiz ediliyor')} lines={4} /></div>}
      {!busy && !card && !error && (
        <div className="panel">
          <EmptyState title={L('No token analyzed yet', 'Henüz token analiz edilmedi')} action={<button type="button" onClick={() => run(() => get<RiskCard>('/api/example-card'), 'saved')}>{L('Use the saved USTRY card', 'Kayıtlı USTRY kartını kullan')}</button>}>
            {L('Enter an asset above and press Analyze, or start from the saved USTRY card. Nothing is signed in this step.', 'Yukarıya bir varlık gir ve Analiz et\'e bas, ya da kayıtlı USTRY kartıyla başla. Bu adımda hiçbir şey imzalanmaz.')}
          </EmptyState>
        </div>
      )}
      {card && <RiskCardView card={card} setCard={setCard} form={form} setForm={setForm} onNext={onNext} />}
    </section>
  );
}

const VERDICT_CLASS: Record<string, string> = { ELIGIBLE_WITH_CONDITIONS: 'good', NEEDS_INPUT: 'warn', NOT_ELIGIBLE: 'bad' };
const RED_CLASS: Record<string, string> = { clear: 'good', needs_input: 'warn', triggered: 'bad' };

const AUTH_LINE = 'PERMISSIONED_WITHOUT_LIQUIDATOR_AUTH';

/** What each red line that waits for an answer needs, and the field that answers it. */
export const MISSING_INPUT: Record<string, { text: string; field: string; link: string; step: 1 | 2 | null; tr: { text: string; link: string } }> = {
  CLAWBACK_WITHOUT_ADAPTER: { text: 'The issuer can claw tokens back. Say whether the pool will price this token through the AegisFi adapter.', field: 'in-adapter', link: 'Answer in the checkbox above', step: 1, tr: { text: 'İhraççı tokenleri geri alabilir. Havuzun bu tokeni AegisFi adaptörü üzerinden fiyatlayıp fiyatlamayacağını söyle.', link: 'Yukarıdaki kutuda yanıtla' } },
  PERMISSIONED_WITHOUT_LIQUIDATOR_AUTH: { text: 'Holders need the issuer’s authorization. Say whether liquidators will be authorized.', field: 'in-liquidator', link: 'Answer in the checkbox above', step: 1, tr: { text: 'Sahiplerin ihraççının yetkilendirmesi gerekir. Likidatörlerin yetkilendirilip yetkilendirilmeyeceğini söyle.', link: 'Yukarıdaki kutuda yanıtla' } },
  NO_PRICE_SOURCE_OR_NAV: { text: 'The only price source can be moved by a thin market, so it cannot also be the reference price. Give the issuer’s NAV.', field: 'in-nav', link: 'Enter the NAV in step 2', step: 2, tr: { text: 'Tek fiyat kaynağı ince bir piyasa tarafından oynatılabilir, bu yüzden referans fiyat da olamaz. İhraççının NAV\'ını gir.', link: '2. adımda NAV\'ı gir' } },
  UNREVIEWED_CUSTOM_CONTRACT: { text: 'This is a custom contract that nobody has reviewed yet. Review it before it is used as collateral.', field: '', link: '', step: null, tr: { text: 'Bu, henüz kimsenin incelemediği özel bir kontrat. Teminat olarak kullanılmadan önce incele.', link: '' } },
};

/** Moves focus to a field; waits a moment when the field is on the next step. */
export function focusField(id: string, tries = 20): void {
  const el = document.getElementById(id);
  if (el) {
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    (el as HTMLElement).focus({ preventScroll: true });
  } else if (tries > 0) setTimeout(() => focusField(id, tries - 1), 100);
}

/** The verdict waits for an answer: say which, in plain words, and link to the field that answers it. */
function MissingInputs({ lines, confirmed, onNext }: { lines: RiskCard['redLines']; confirmed: boolean; onNext: () => void }) {
  const L = useL();
  const open = lines.filter((r) => r.status === 'needs_input');
  if (open.length === 0) return null;
  return (
    <div className="missing-inputs" role="status">
      <b>{L('What the verdict still needs from you', 'Kararın senden hâlâ beklediği')}</b>
      <ul>
        {open.map((r) => {
          const m = MISSING_INPUT[r.id];
          if (!m) return <li key={r.id}>{r.rule}</li>;
          return (
            <li key={r.id}>
              {L(m.text, m.tr.text)}{' '}
              {m.step === 1 && (
                <button type="button" className="link" onClick={() => focusField(m.field)}>
                  {L('Go to the checkbox', 'Kutuya git')}
                </button>
              )}
              {m.step === 2 && (
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    if (!confirmed) return focusField('class-hint');
                    onNext();
                    focusField(m.field);
                  }}
                >
                  {confirmed ? L('Go to the NAV field', 'NAV alanına git') : L('Confirm the asset class first', 'Önce varlık sınıfını onayla')}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function RiskCardView({ card, setCard, form, setForm, onNext }: { card: RiskCard; setCard: (c: RiskCard) => void; form: TokenForm; setForm: (f: TokenForm) => void; onNext: () => void }) {
  const L = useL();
  const t = card.token;
  const needsAuth = card.issuer?.powers.requiresAuthorization === true;
  // The checkbox answers the red line here; the risk engine re-evaluates it from the same flag.
  const redLines = card.redLines.map((r) =>
    r.id === AUTH_LINE && needsAuth ? { ...r, status: form.liquidatorAuthorizationPlanned ? ('clear' as const) : ('needs_input' as const) } : r,
  );
  const cls = card.assetClass;
  const confirmed = classConfirmed(card);
  const setClass = (value: string) => {
    setForm({ ...form, assetClass: value });
    setCard({ ...card, assetClass: { value: value as RiskCard['assetClass']['value'], source: 'manual' } });
  };
  const iss = card.issuer;
  const m = card.markets.summary;
  const pools = [...card.markets.amm.pools].sort((x, y) => y.tokenReserve - x.tokenReserve).slice(0, 5);
  const ps = card.priceSource;
  const findings = [...card.warnings, ...card.liquidation.findings];
  return (
    <div className="panel">
      <div className="card-head">
        <div>
          <h2>
            {t.code ?? t.symbol ?? 'Token'} <span className="muted small">{card.network}</span>
          </h2>
          <p className="muted small mono">{t.asset ?? t.contractId}</p>
          {card.sep1?.status === 'ok' && <Verified card={card} />}
        </div>
        <span className={`badge ${VERDICT_CLASS[card.verdict.status] ?? 'warn'}`}>{card.verdict.status.replaceAll('_', ' ')}</span>
      </div>
      <p>{card.verdict.summary}</p>
      <MissingInputs lines={redLines} confirmed={confirmed} onNext={onNext} />

      <div className="setup-box">
        <label>
          {L('Asset class', 'Varlık sınıfı')}
          <span className="class-row">
            <select value={cls.value} onChange={(e) => setClass(e.target.value)} aria-describedby="class-hint">
              {ASSET_CLASSES.map((c) => (
                <option key={c} value={c}>
                  {c.replaceAll('_', ' ')}
                </option>
              ))}
            </select>
            {confirmed ? (
              <span className="verified" role="status">
                {L('✓ confirmed', '✓ onaylandı')}
              </span>
            ) : (
              <button type="button" className="primary" onClick={() => setClass(cls.value)}>
                {L('Confirm', 'Onayla')}
              </button>
            )}
          </span>
          <span className="field-hint" id="class-hint">
            {!confirmed && cls.source === 'stellar_toml' ? L(`Suggested from the issuer's ${cls.basis ?? 'stellar.toml'}. Confirm or change it. `, `İhraççının ${cls.basis ?? 'stellar.toml'} dosyasından önerildi. Onayla ya da değiştir. `) : ''}
            {!confirmed && cls.source !== 'stellar_toml' ? L('Nothing to suggest from: choose one and confirm. ', 'Öneri çıkarılamadı: birini seç ve onayla. ') : ''}
            {L(CLASS_HINT, CLASS_HINT_TR)}
          </span>
        </label>
        {needsAuth && (
          <label className="check">
            <input id="in-liquidator" type="checkbox" checked={form.liquidatorAuthorizationPlanned} onChange={(e) => setForm({ ...form, liquidatorAuthorizationPlanned: e.target.checked })} />
            <span>
              {L('Liquidators will be authorized by the issuer (AUTH_REQUIRED)', 'Likidatörler ihraççı tarafından yetkilendirilecek (AUTH_REQUIRED)')}
              <span className="field-hint block">{L(LIQUIDATOR_NOTE, LIQUIDATOR_NOTE_TR)}</span>
            </span>
          </label>
        )}
      </div>

      <div className="tiles">
        <Tile label={L('Market mid price', 'Piyasa orta fiyatı')} value={price(m.midPriceUsd)} />
        <Tile label={L('Oracle price', 'Oracle fiyatı')} value={price(ps.priceUsd)} sub={ps.ageSecs !== null && ps.ageSecs !== undefined ? L(`${num(ps.ageSecs)} s old`, `${num(ps.ageSecs)} sn eski`) : undefined} />
        <Tile label={L('7-day volume', '7 günlük hacim')} value={usd(m.volume7dUsd)} />
        <Tile label={L('Spread', 'Makas')} value={m.spreadPct !== null && m.spreadPct !== undefined ? `${num(m.spreadPct, 3)}%` : '–'} />
        <Tile label={L('Daily volatility', 'Günlük oynaklık')} value={m.volatility ? `${num(m.volatility.dailyStdDevPct, 2)}%` : '–'} sub={volatilitySub(m.volatility, L)} />
        <Tile label={L('Circulating', 'Dolaşımda')} value={num(card.supply?.circulating)} />
      </div>

      <div className="cols">
        <div>
          <h3>{L('Issuer powers', 'İhraççı yetkileri')}</h3>
          <ul className="facts">
            <li>
              <Flag on={iss?.powers.canFreeze ?? false} /> {L('Can freeze holders (AUTH_REVOCABLE)', 'Sahipleri dondurabilir (AUTH_REVOCABLE)')}
            </li>
            <li>
              <Flag on={iss?.powers.canClawback ?? false} /> {L('Can claw back (AUTH_CLAWBACK_ENABLED)', 'Geri alabilir (AUTH_CLAWBACK_ENABLED)')}
            </li>
            <li>
              <Flag on={iss?.powers.requiresAuthorization ?? false} /> {L('Holders need authorization (AUTH_REQUIRED)', 'Sahipler yetkilendirme ister (AUTH_REQUIRED)')}
            </li>
            <li>
              <Flag on={!(iss?.powers.flagsLocked ?? false)} /> {L('Flags can still change', 'Bayraklar hâlâ değişebilir')}
            </li>
          </ul>
          <p className="muted small">
            {L('Issuer', 'İhraççı')} {short(iss?.accountId)} {iss?.homeDomain ? `· ${iss.homeDomain}` : ''} · SAC admin {t.sac?.adminIsIssuer ? L('is the issuer', 'ihraççının kendisi') : short(t.sac?.admin ?? null)}
          </p>
          {iss?.control && (
            <p className="muted small">
              {L('Keys needed to act', 'İşlem için gereken anahtarlar')}: {L('freeze/authorize', 'dondur/yetkilendir')} {keys(iss.control.keysForLow, L)} · {L('clawback, payments', 'geri alma, ödemeler')} {keys(iss.control.keysForMedium, L)} · {L('change signers', 'imzacıları değiştir')} {keys(iss.control.keysForHigh, L)}
            </p>
          )}
        </div>
        <div>
          <h3>{L('Red lines', 'Kırmızı çizgiler')}</h3>
          <ul className="facts">
            {redLines.map((r) => (
              <li key={r.id}>
                <span className={`dot ${RED_CLASS[r.status]}`} aria-hidden="true" />
                <span>
                  <b>{L(r.status.replace('_', ' '), RED_STATUS_TR[r.status] ?? r.status.replace('_', ' '))}</b> · {r.rule}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <div className="cols">
        <div>
          <h3>{L('Supply and holders', 'Arz ve sahipler')}</h3>
          {card.supply ? (
            <ul className="facts">
              <li>{L('Total outstanding', 'Toplam dolaşımdaki')} {num(card.supply.totalOutstanding ?? card.supply.circulating)}</li>
              {card.supply.contractShare !== null && card.supply.contractShare !== undefined && <li>{L('Held by Soroban contracts (pools, vaults, AMMs)', 'Soroban kontratlarında (havuzlar, kasalar, AMM\'ler)')}: {pct(card.supply.contractShare)}</li>}
              {card.supply.concentration ? (
                <>
                  <li>
                    {L('Largest holder', 'En büyük sahip')} {pct(card.supply.concentration.top1Share)} · {L('top 10', 'ilk 10')} {pct(card.supply.concentration.top10Share)}
                    {card.supply.concentration.complete ? '' : L(` (first ${num(card.supply.concentration.scannedAccounts)} accounts read)`, ` (ilk ${num(card.supply.concentration.scannedAccounts)} hesap okundu)`)}
                  </li>
                  {card.supply.concentration.topHolders.slice(0, 3).map((h) => (
                    <li key={h.account} className="small mono">
                      {short(h.account)} · {num(h.balance)} ({pct(h.share)})
                    </li>
                  ))}
                </>
              ) : (
                <li className="muted">{L('Holder concentration not read', 'Sahip yoğunlaşması okunmadı')}</li>
              )}
            </ul>
          ) : (
            <p className="muted small">{L('Not a classic asset: supply is read from the contract only.', 'Klasik bir varlık değil: arz yalnızca kontrattan okunur.')}</p>
          )}
        </div>
        <div>
          <h3>stellar.toml (SEP-1)</h3>
          {card.sep1 ? (
            <ul className="facts">
              <li>
                <span className={`dot ${card.sep1.status === 'ok' ? 'good' : card.sep1.status === 'not_listed' || card.sep1.status === 'invalid' ? 'bad' : 'warn'}`} aria-hidden="true" />
                <span>
                  <b>{L(SEP1_LABEL[card.sep1.status] ?? card.sep1.status, SEP1_LABEL_TR[card.sep1.status] ?? card.sep1.status)}</b>
                  {card.sep1.homeDomain ? ` · ${card.sep1.homeDomain}` : ''}
                  {card.sep1.error ? ` · ${card.sep1.error}` : ''}
                </span>
              </li>
              {card.sep1.orgName && <li>{L('Organization', 'Kuruluş')}: {card.sep1.orgName}</li>}
              {card.sep1.currency && (
                <>
                  {card.sep1.currency.anchorAsset && (
                    <li>
                      {L('Backed by', 'Dayanağı')}: {card.sep1.currency.anchorAsset}
                      {card.sep1.currency.anchorAssetType ? ` (${card.sep1.currency.anchorAssetType})` : ''}
                    </li>
                  )}
                  <li>
                    {L('Reserve attestation', 'Rezerv teyidi')}:{' '}
                    {card.sep1.currency.attestationOfReserve && /^https:\/\//.test(card.sep1.currency.attestationOfReserve) ? (
                      <a href={card.sep1.currency.attestationOfReserve} target="_blank" rel="noreferrer noopener">
                        {L('published', 'yayımlandı')}
                      </a>
                    ) : (
                      L('none listed', 'listelenmemiş')
                    )}
                  </li>
                  {card.sep1.currency.regulated && <li>{L('SEP-8 regulated: every transfer needs the issuer\'s approval server', 'SEP-8 düzenlemeli: her transfer ihraççının onay sunucusunu ister')}</li>}
                </>
              )}
            </ul>
          ) : (
            <p className="muted small">{L('Not checked (card older than schema 1.3.0).', 'Kontrol edilmedi (kart 1.3.0 şemasından eski).')}</p>
          )}
        </div>
      </div>

      {m.bidDepthUsd && m.bidDepthUsd.length > 0 && (
        <>
          <h3>{L('Bid depth (what a liquidator can sell into)', 'Alış derinliği (likidatörün satabileceği)')}</h3>
          <table className="table">
            <thead>
              <tr>
                <th>{L('Within', 'Aralık')}</th>
                <th>{L('Order books', 'Emir defterleri')}</th>
                <th>AMM</th>
                <th>{L('Total', 'Toplam')}</th>
              </tr>
            </thead>
            <tbody>
              {m.bidDepthUsd.map((b) => (
                <tr key={b.bandPct}>
                  <td>{b.bandPct}%</td>
                  <td>{usd(b.sdexUsd)}</td>
                  <td>{usd(b.ammUsd)}</td>
                  <td>
                    {usd(b.totalUsd)}
                    {b.lowerBound ? L(' or more', ' ya da daha fazla') : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {pools.length > 0 && (
        <>
          <h3>{L(`AMM pools (largest ${pools.length} by token reserve)`, `AMM havuzları (token rezervine göre en büyük ${pools.length})`)}</h3>
          <table className="table">
            <thead>
              <tr>
                <th>{L('Protocol', 'Protokol')}</th>
                <th>{L('Against', 'Karşı')}</th>
                <th>{L('Token reserve', 'Token rezervi')}</th>
                <th>{L('Counter reserve', 'Karşı rezerv')}</th>
                <th>{L('Fee', 'Ücret')}</th>
              </tr>
            </thead>
            <tbody>
              {pools.map((p) => (
                <tr key={p.id}>
                  <td>{p.protocol}</td>
                  <td className="mono small">{p.counter === 'native' ? 'XLM' : p.counter.split(':')[0]}</td>
                  <td>{num(p.tokenReserve)}</td>
                  <td>{num(p.counterReserve)}</td>
                  <td>{num(p.feeBp / 100, 2)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {findings.length > 0 && (
        <>
          <h3>{L('Findings', 'Bulgular')}</h3>
          <ul className="findings">
            {findings.map((f, i) => (
              <li key={`${f.code}-${i}`} className={f.severity}>
                <b>{f.code.replaceAll('_', ' ').toLowerCase()}</b> · <Plain text={f.message} />
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="row actions">
        <button type="button" className="primary" onClick={onNext} disabled={!confirmed}>
          {L('Next: parameters →', 'Sonraki: parametreler →')}
        </button>
        {!confirmed && <span className="field-hint">{L('Confirm the asset class first.', 'Önce varlık sınıfını onayla.')}</span>}
      </div>
    </div>
  );
}

/** Upper bound and tail shape (card 1.4.0); older cards have neither. */
function volatilitySub(v: RiskCard['markets']['summary']['volatility'], L: (en: string, tr: string) => string): string | undefined {
  if (!v || typeof v.dailyStdDevUpperPct !== 'number') return undefined;
  const parts = [L(`≤ ${num(v.dailyStdDevUpperPct, 2)}% at ${num(v.upperConfidence * 100)}%`, `≤ ${num(v.dailyStdDevUpperPct, 2)}% (%${num(v.upperConfidence * 100)} güvenle)`)];
  if (typeof v.excessKurtosis === 'number') parts.push(L(`kurtosis ${num(v.excessKurtosis, 1)}`, `basıklık ${num(v.excessKurtosis, 1)}`));
  if (typeof v.tradedHourShare === 'number') parts.push(L(`${num(v.tradedHourShare * 100)}% of hours traded`, `saatlerin %${num(v.tradedHourShare * 100)}'inde işlem var`));
  return parts.join(' · ');
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string | undefined }) {
  return (
    <div className="tile">
      <div className="tile-label">{label}</div>
      <div className="tile-value">{value}</div>
      {sub && <div className="tile-sub">{sub}</div>}
    </div>
  );
}

const RED_STATUS_TR: Record<string, string> = { clear: 'temiz', needs_input: 'girdi bekliyor', triggered: 'tetiklendi' };

const SEP1_LABEL_TR: Record<string, string> = {
  ok: 'Token ihraççı tarafından listelenmiş',
  not_listed: 'İhraççının stellar.toml dosyasında listelenmemiş',
  no_home_domain: 'İhraççının ana alan adı yok',
  fetch_failed: 'stellar.toml okunamadı',
  invalid: 'stellar.toml geçersiz',
  skipped: 'Kontrol edilmedi',
};

const SEP1_LABEL: Record<string, string> = {
  ok: 'Token listed by the issuer',
  not_listed: "Not listed in the issuer's stellar.toml",
  no_home_domain: 'Issuer has no home domain',
  fetch_failed: 'stellar.toml could not be read',
  invalid: 'stellar.toml invalid',
  skipped: 'Not checked',
};

function keys(n: number | null, L: (en: string, tr: string) => string): string {
  return n === null ? L('impossible (locked)', 'imkânsız (kilitli)') : L(`${n} key${n === 1 ? '' : 's'}`, `${n} anahtar`);
}

function Flag({ on }: { on: boolean }) {
  const L = useL();
  return <span className={`flag ${on ? 'on' : 'off'}`}>{on ? L('yes', 'evet') : L('no', 'hayır')}</span>;
}
