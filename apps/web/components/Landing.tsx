'use client';
import { useEffect, useId, useState, type KeyboardEvent, type ReactNode } from 'react';
import { BrandReplay, BrandVideo } from './BrandVideo.tsx';
import { PROOF, proofDate } from '../lib/proof.ts';
import { fmt, useI18n, useT, type Lang } from '../lib/i18n.tsx';
import { REPO_URL, usd } from '../lib/site.ts';
import type { LandingData } from '../lib/landing-data.ts';
import { GradeInfo } from './ScanScreen.tsx';
import { A } from './A.tsx';

/** Yellow bubble with an arrow, the trailing mark of every call-to-action pill. */
export function CtaArrow() {
  return (
    <span className="cta-dot" aria-hidden="true">
      <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor">
        <path d="M12.44 8.5H1.65v-1h10.79L7.29 2.35 8 1.65 14.35 8 8 14.35l-.71-.7z" />
      </svg>
    </span>
  );
}

export function SectHead({ id, label, note }: { id?: string; label: string; note: string }) {
  return (
    <div className="sect-head">
      <h2 id={id} className="label">
        {label}
      </h2>
      <p className="label-note wide-note">{note}</p>
    </div>
  );
}

/** A button that opens and closes a region; `aria-expanded` tells assistive technology which. */
function Disclosure({ label, children, className = '' }: { label: string; children: ReactNode; className?: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className={`disc ${className}`}>
      <button type="button" className="disc-btn" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)}>
        <span className="disc-caret" aria-hidden="true">{open ? '−' : '+'}</span> {label}
      </button>
      <div id={id} hidden={!open} className="disc-body">
        {children}
      </div>
    </div>
  );
}

/** EN / TR switch; the choice is kept in localStorage by the provider. */
export function LangSwitch() {
  const { lang, setLang, s } = useI18n();
  return (
    <div className="lang-switch" role="group" aria-label={s.nav.language}>
      {(['en', 'tr'] as Lang[]).map((l) => (
        <button key={l} type="button" aria-pressed={lang === l} className={lang === l ? 'on' : ''} lang={l} onClick={() => setLang(l)}>
          {l.toUpperCase()}
        </button>
      ))}
    </div>
  );
}

/* ---------------------------------------------------------------- Hero */

/** Static product card for the hero: the YieldBlox price check as AegisFi answers it. */
export function HeroCard({ data }: { data: LandingData }) {
  const s = useT().card;
  const y = data.yieldblox;
  return (
    <div className="hero-cards">
      <article className="product-card" aria-label={s.aria}>
        <span className="product-badge">{fmt(s.badge, { n: data.scenarioCount })}</span>
        <p className="product-title">{s.title}</p>
        <dl className="product-rows">
          <div>
            <dt>{s.source}</dt>
            <dd>
              <del>{usd(y.sourcePriceUsd)}</del>
            </dd>
          </div>
          <div>
            <dt>{s.answers}</dt>
            <dd className="gold-ink">
              {usd(y.adapterPriceUsd, 3)} <span className="cap-badge">{s.capped}</span>
            </dd>
          </div>
        </dl>
        <svg className="product-chart" viewBox="0 0 220 64" role="img" aria-label={s.chartAria} preserveAspectRatio="none">
          <line x1="0" y1="46" x2="220" y2="46" className="pc-cap" />
          <polyline className="pc-raw" points="0,58 60,56 100,52 130,34 150,4 220,4" />
          <polyline className="pc-aegis" points="0,58 60,56 100,52 130,46 220,46" />
        </svg>
        <p className="product-chart-key">
          <span className="pc-k raw">{s.chartRaw}</span> <span className="pc-k aegis">{s.chartAegis}</span>
        </p>
        <p className="product-foot">
          {fmt(s.foot, { with: usd(y.borrowedWithUsd, 0), without: usd(y.borrowedWithoutUsd) })}
        </p>
        <p className="product-note">{s.note}</p>
      </article>
      <aside className="product-card small" aria-label={s.todayAria}>
        <p className="product-today">
          {s.today} <strong>≈ ${Math.round(data.ustryMaxBorrowUsd / 1000)}k</strong>
        </p>
      </aside>
    </div>
  );
}

/* ---------------------------------------------------------------- Proof bar */

/**
 * The evidence, right under the hero: claims passing (from the last `pnpm proof` run),
 * scenario count and the YieldBlox before/after. Every figure is read from committed data.
 */
export function ProofBar({ data }: { data: LandingData }) {
  const s = useT();
  const total = PROOF.claims.length;
  const passed = PROOF.claims.filter((c) => c.status === 'passed').length;
  const y = data.yieldblox;
  return (
    <section className="proof-bar" aria-label={s.proofBar.aria}>
      <dl>
        <div>
          <dt>{s.proofBar.claims}</dt>
          <dd>
            <i className={`dot ${passed === total ? 'good' : 'bad'}`} aria-hidden="true" />
            {passed}/{total}
          </dd>
        </div>
        <div>
          <dt>{s.proofBar.scenarios}</dt>
          <dd>{data.scenarioCount}</dd>
        </div>
        <div className="proof-bar-wide">
          <dt>{s.proofBar.yieldblox}</dt>
          <dd>
            <del>{usd(y.borrowedWithoutUsd)}</del> <span aria-hidden="true">→</span> <span className="gold-ink">{usd(y.borrowedWithUsd, 0)}</span>
          </dd>
        </div>
      </dl>
      <p>
        {fmt(s.proofBar.last, { date: proofDate(PROOF), env: PROOF.environment === 'ci' ? s.trust.ci : s.trust.local })} ·{' '}
        <A href="/proof">{s.proofBar.see} →</A>
      </p>
    </section>
  );
}

/* ---------------------------------------------------------------- Technology strip */

const TECH = [
  { label: 'Stellar testnet', href: 'https://developers.stellar.org/docs/networks' },
  { label: 'Soroban', href: 'https://developers.stellar.org/docs/build/smart-contracts/overview' },
  { label: 'Blend v2', href: 'https://docs.blend.capital' },
  { label: 'Reflector', href: 'https://reflector.network' },
  { label: 'SEP-40', href: 'https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0040.md' },
  { label: 'Freighter', href: 'https://docs.freighter.app' },
] as const;

export function TechStrip() {
  const s = useT();
  return (
    <section className="tech-strip" aria-label={s.techAria}>
      <ul>
        {TECH.map((t) => (
          <li key={t.label}>
            <a href={t.href} target="_blank" rel="noopener noreferrer">
              {t.label}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ---------------------------------------------------------------- YieldBlox headline numbers */

export function LessonNumbers({ data }: { data: LandingData }) {
  const s = useT().lesson;
  const y = data.yieldblox;
  return (
    <div className="big-numbers">
      <div className="big-number bad">
        <strong>{usd(y.borrowedWithoutUsd)}</strong>
        <span>{s.without}</span>
      </div>
      <div className="big-number good">
        <strong>{usd(y.borrowedWithUsd)}</strong>
        <span>{s.withAegis}</span>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- YieldBlox step by step */

export function AttackStory({ data }: { data: LandingData }) {
  const s = useT().story;
  const y = data.yieldblox;
  const v = { src: usd(y.sourcePriceUsd), cap: usd(y.adapterPriceUsd, 3), borrowNo: usd(y.borrowedWithoutUsd), borrowWith: usd(y.borrowedWithUsd, 0) };
  return (
    <div className="story">
      <h3 className="story-title">{s.label}</h3>
      <ol className="story-list">
        {s.steps.map((st, i) => (
          <li key={st.title} className="story-step">
            <span className="how-n" aria-hidden="true">{i + 1}</span>
            <strong>{st.title}</strong>
            <p className="story-bad"><span>{s.without}</span> {fmt(st.without, v)}</p>
            <p className="story-good"><span>{s.withAegis}</span> {fmt(st.withAegis, v)}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}

/* ---------------------------------------------------------------- How it works */

export function HowItWorks({ scenarioCount }: { scenarioCount: number }) {
  const [open, setOpen] = useState<number | null>(0);
  const monitorDoc = REPO_URL ? `${REPO_URL}/blob/main/GOVERNANCE.md` : null;
  const h = useT().how;
  const steps = h.steps.map((x) => ({ ...x, short: fmt(x.short, { n: scenarioCount }) }));
  return (
    <ol className="how-list">
      {steps.map((s, i) => {
        const isOpen = open === i;
        return (
          <li key={s.title} className={`how-item ${isOpen ? 'open' : ''}`}>
            <h3 className="how-h">
              <button type="button" aria-expanded={isOpen} aria-controls={`how-panel-${i}`} id={`how-btn-${i}`} onClick={() => setOpen(isOpen ? null : i)}>
                <span className="how-n" aria-hidden="true">{i + 1}</span>
                <span className="how-t">
                  <strong>{s.title}</strong>
                  <span>{s.short}</span>
                </span>
                <span className="how-caret" aria-hidden="true">{isOpen ? '−' : '+'}</span>
              </button>
            </h3>
            <div id={`how-panel-${i}`} role="region" aria-labelledby={`how-btn-${i}`} hidden={!isOpen} className="how-body">
              <p>{s.more}</p>
              {i < 4 ? (
                <A href={`/workbench?step=${i + 1}`}>{h.tryIt}</A>
              ) : monitorDoc ? (
                <a href={monitorDoc} target="_blank" rel="noopener noreferrer">
                  {h.monitorDocs}
                </a>
              ) : (
                <span className="muted small">{h.monitorFallback}</span>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/* ---------------------------------------------------------------- What's inside */

type TileMeta = { module: string; label?: 'iface'; grade?: boolean; scenarios?: boolean };
const MAIN_META: TileMeta[] = [{ module: 'packages/analyzer' }, { module: 'packages/risk-engine' }, { module: 'contracts/aegis-adapter', label: 'iface' }, { module: 'packages/simulator', scenarios: true }];
const MORE_META: TileMeta[] = [{ module: 'pnpm scan-pool', grade: true }, { module: 'pnpm monitor' }, { module: 'scripts/testnet' }, { module: 'adapter governance' }];

interface TileText { title: string; plain: string; text: string; output: string }

function TileCard({ meta, t, scenarioCount }: { meta: TileMeta; t: TileText; scenarioCount: number }) {
  const s = useT().inside;
  return (
    <article className="svc">
      <div className="svc-top">
        <span className="svc-mod">{meta.module}</span>
      </div>
      <h3>{t.title}</h3>
      <p>{t.plain}</p>
      <Disclosure label={s.technical} className="svc-tech">
        <p>{t.text}</p>
      </Disclosure>
      <div className="svc-out">
        <span>{meta.label === 'iface' ? s.iface : s.output}</span>
        <strong>
          {meta.scenarios ? fmt(s.scenarios, { n: scenarioCount }) : t.output}
          {meta.grade && <GradeInfo />}
        </strong>
      </div>
    </article>
  );
}

export function WhatsInside({ scenarioCount }: { scenarioCount: number }) {
  const s = useT().inside;
  return (
    <>
      <blockquote className="infra-quote inside-quote">
        {s.quoteA}
        <span className="hero-title-em">{s.quoteEm}</span>
        {s.quoteB}
      </blockquote>
      <div className="tile-grid">
        {s.main.map((t, i) => (
          <TileCard key={MAIN_META[i]!.module} meta={MAIN_META[i]!} t={t} scenarioCount={scenarioCount} />
        ))}
      </div>
      <Disclosure label={s.moreTools} className="more-tools">
        <div className="tile-grid">
          {s.more.map((t, i) => (
            <TileCard key={MORE_META[i]!.module} meta={MORE_META[i]!} t={t} scenarioCount={scenarioCount} />
          ))}
        </div>
      </Disclosure>
    </>
  );
}

/* ---------------------------------------------------------------- Trust: Design / Limits / Tests */

// Each tag's decision ids link to docs/decisions/<id>.md, rendered at /decisions/<id>. Tags stay in English.
const DESIGN_TAGS = ['D1 · D11 · D15 · upside', 'D14 · D16 · downside', 'D2 · fixed mode', 'D10 · timelock'] as const;
const LIMIT_TAGS = ['D12', 'D15', 'pool admin', 'D2', 'D3', 'issuer', 'D17'] as const;

function DecisionTag({ tag }: { tag: string }) {
  const parts = tag.split(' · ');
  return (
    <span className="svc-mod">
      {parts.map((p, i) => (
        <span key={p}>
          {i > 0 ? ' · ' : ''}
          {/^D\d+$/.test(p) ? (
            <A className="decision-link" href={`/decisions/${p.toLowerCase()}`} title={`Design decision ${p}`}>
              {p}
            </A>
          ) : (
            p
          )}
        </span>
      ))}
    </span>
  );
}

const TABS = ['design', 'limits', 'tests'] as const;
type TrustTab = (typeof TABS)[number];

/** `#trust`, `#trust-design`, `#trust-limits`, `#trust-tests` → the tab to show (or null: not ours). */
function tabFromHash(hash: string): TrustTab | null {
  if (hash === '#trust') return 'design';
  const m = /^#trust-(design|limits|tests)$/.exec(hash);
  return m ? (m[1] as TrustTab) : null;
}

export function Trust() {
  const s = useT().trust;
  const [tab, setTab] = useState<TrustTab>('design');

  // Open the tab a link or the address bar asks for, now and whenever the hash changes.
  useEffect(() => {
    const apply = (scroll: boolean) => {
      const t = tabFromHash(window.location.hash);
      if (!t) return;
      setTab(t);
      if (scroll) requestAnimationFrame(() => document.getElementById('trust')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    };
    apply(false);
    const onHash = () => apply(true);
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const choose = (t: TrustTab) => {
    setTab(t);
    try {
      window.history.replaceState(null, '', `#trust-${t}`);
    } catch {
      /* a sandboxed frame may refuse; the tab still switches */
    }
  };

  const onKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const i = TABS.indexOf(tab);
    const next = e.key === 'ArrowRight' ? TABS[(i + 1) % TABS.length] : e.key === 'ArrowLeft' ? TABS[(i + TABS.length - 1) % TABS.length] : e.key === 'Home' ? TABS[0] : e.key === 'End' ? TABS[TABS.length - 1] : null;
    if (!next) return;
    e.preventDefault();
    choose(next);
    document.getElementById(`trust-tab-${next}`)?.focus();
  };

  return (
    <section className="sect trust" id="trust" aria-labelledby="trust-title">
      <SectHead id="trust-title" label={s.label} note={s.note} />
      <div className="modes trust-tabs" role="tablist" aria-label={s.tabsAria}>
        {TABS.map((t) => (
          <button key={t} type="button" role="tab" id={`trust-tab-${t}`} aria-selected={tab === t} aria-controls={`trust-panel-${t}`} tabIndex={tab === t ? 0 : -1} className={`mode ${tab === t ? 'active' : ''}`} onClick={() => choose(t)} onKeyDown={onKey}>
            {s[t]}
          </button>
        ))}
      </div>

      <div role="tabpanel" id="trust-panel-design" aria-labelledby="trust-tab-design" hidden={tab !== 'design'} tabIndex={0}>
        <p className="trust-lead">{s.designLead}</p>
        <div className="diff-list">
          {s.design_cards.map((d, i) => (
            <article key={DESIGN_TAGS[i]} className="card diff-card">
              <div className="svc-top">
                <DecisionTag tag={DESIGN_TAGS[i]!} />
              </div>
              <h3>{d.title}</h3>
              <p>{d.text}</p>
            </article>
          ))}
        </div>
        <p className="diff-more">
          <A href="/decisions">{s.allDecisions}</A> · <A href="/pools">{s.poolTable}</A> · <A href="/guard">{s.adminHandover}</A>
        </p>
      </div>

      <div role="tabpanel" id="trust-panel-limits" aria-labelledby="trust-tab-limits" hidden={tab !== 'limits'} tabIndex={0}>
        <p className="trust-lead">{s.limitsLead}</p>
        <div className="diff-list">
          {s.limit_cards.map((d, i) => (
            <article key={d.title} className="card diff-card">
              <div className="svc-top">
                <DecisionTag tag={LIMIT_TAGS[i]!} />
              </div>
              <h3>{d.title}</h3>
              <p>{d.text}</p>
            </article>
          ))}
        </div>
      </div>

      <div role="tabpanel" id="trust-panel-tests" aria-labelledby="trust-tab-tests" hidden={tab !== 'tests'} tabIndex={0}>
        <p className="trust-lead">{fmt(s.testsLead, { date: proofDate(PROOF), env: PROOF.environment === 'ci' ? s.ci : s.local })}</p>
        <div className="proof-grid">
          {PROOF.claims.map((c) => (
            <figure key={c.id} className="card proof-card">
              <span className="term-mark" aria-hidden="true">&gt;_</span>
              <p className="proof-text">{c.statement}</p>
              <figcaption>
                <span className={`pass ${c.status}`} title={`${c.tests.length} test${c.tests.length === 1 ? '' : 's'}, run ${proofDate(PROOF)}`}>
                  <i className={`dot ${c.status === 'passed' ? 'good' : 'bad'}`} /> {s[c.status]} · {proofDate(PROOF)}
                </span>
                <span className="svc-mod">{c.suite}</span>
                <cite>{c.source}</cite>
                <A className="proof-link" href={`/proof#${c.id}`}>
                  {c.tests.length === 1 ? s.seeTest : fmt(s.seeTests, { n: c.tests.length })}
                </A>
              </figcaption>
            </figure>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ---------------------------------------------------------------- Closing and footer */

export function Closing() {
  const s = useT().closing;
  return (
    <section className="sect closing" aria-labelledby="closing-title">
      <h2 id="closing-title" className="closing-title">
        {s.title1} <span className="hero-title-em">{s.em}</span>
      </h2>
      <div className="hero-cta">
        <A className="cta solid" href="/workbench">
          {s.open}
          <CtaArrow />
        </A>
        <A className="cta" href="/workbench?tab=scan">
          {s.scan}
          <CtaArrow />
        </A>
      </div>
    </section>
  );
}

export function SiteFooter() {
  const n = useT();
  const s = n.footer;
  return (
    <footer className="site-foot">
      <p className="foot-mark" aria-hidden="true" data-text="AegisFi" />
      <div className="foot-cols">
        <div>
          <span className="brand-lock">
            <span className="brand small-brand">
              <BrandVideo className="brand-clip-sm" />
            </span>
            <BrandReplay label={n.nav.replayLogo} />
          </span>
          <p className="foot-line">{s.line}</p>
        </div>
        <nav aria-label={s.aria}>
          <span className="foot-k">{s.explore}</span>
          <a href="#how">{n.nav.how}</a>
          <a href="#numbers">{n.nav.yieldblox}</a>
          <a href="#trust">{n.nav.trust}</a>
          <a href="#workbench">{n.nav.workbench}</a>
        </nav>
        <div>
          <span className="foot-k">{s.links}</span>
          {REPO_URL && (
            <a href={REPO_URL} target="_blank" rel="noopener noreferrer">
              GitHub
            </a>
          )}
          <A href="/decisions">{s.decisions}</A>
          <A href="/methodology">{s.methodology}</A>
          {REPO_URL && (
            <a href={`${REPO_URL}/blob/main/docs/security/THREAT-MODEL.md`} target="_blank" rel="noopener noreferrer">
              {s.threat}
            </a>
          )}
          <A href="/proof">{s.proof}</A>
        </div>
      </div>
      <p className="foot-base">{s.base1}</p>
      <p className="foot-base">{s.base2}</p>
    </footer>
  );
}
