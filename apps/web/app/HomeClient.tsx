'use client';
import { useEffect, useRef, useState } from 'react';
import type { RiskCard } from '@aegisfi/analyzer';
import type { RiskReport } from '@aegisfi/risk-engine';
import { get, post } from '../components/api.ts';
import { BoundPanel, CeilingChart, maxBorrowLine, ParamsPanel, RiskCardPanel, type PanelData } from '../components/Visuals.tsx';
import { AttackStory, Closing, CtaArrow, HeroCard, HowItWorks, LessonNumbers, ProofBar, SectHead, SiteFooter, TechStrip, Trust, WhatsInside } from '../components/Landing.tsx';
import type { LandingData } from '../lib/landing-data.ts';
import { EXAMPLE_ASSUMPTIONS } from '../lib/workbench-state.ts';
import { fmt, useT } from '../lib/i18n.tsx';
import { A } from '../components/A.tsx';



const AUDIENCE_ART = ['card', 'params', 'bound'] as const;

export default function Home({ landing }: { landing: LandingData }) {
  const s = useT();
  // Who it's for: the analyzer's USTRY mainnet card and the risk engine's proposal for it.
  const [demo, setDemo] = useState<{ card: RiskCard | null; report: RiskReport | null; card_: PanelData; report_: PanelData }>({ card: null, report: null, card_: 'loading', report_: 'loading' });
  // The two API calls start only when the "who it's for" section is near the screen, not on first paint.
  const forRef = useRef<HTMLElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = forRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return setNear(true);
    const io = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && (setNear(true), io.disconnect()), { rootMargin: '600px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  useEffect(() => {
    if (!near) return;
    let live = true;
    get<RiskCard>('/api/example-card')
      .then(async (c) => {
        if (!live) return;
        setDemo((d) => ({ ...d, card: c, card_: 'live' }));
        try {
          const r = await post<RiskReport>('/api/recommend', { card: c, ...EXAMPLE_ASSUMPTIONS, referenceNavUsd: c.plannedSetup.referenceNavUsd ?? EXAMPLE_ASSUMPTIONS.referenceNavUsd, usesAegisAdapter: true, liquidatorAuthorizationPlanned: null, edits: {} });
          if (live) setDemo((d) => ({ ...d, report: r, report_: r.recommendations ? 'live' : 'illustrative' }));
        } catch {
          if (live) setDemo((d) => ({ ...d, report_: 'illustrative' }));
        }
      })
      .catch(() => live && setDemo((d) => ({ ...d, card_: 'illustrative', report_: 'illustrative' })));
    return () => {
      live = false;
    };
  }, [near]);


  return (
    <>
      <main id="main" tabIndex={-1}>
      <header className="hero" id="top">
        <div className="hero-grid">
          <div className="hero-copy">
            <p className="hero-eyebrow">
              <span className="hero-name">AegisFi</span>
              <span aria-hidden="true">·</span> {s.hero.eyebrow}
              <span className="hero-badge">{s.hero.badge}</span>
            </p>
            <h1 className="hero-title">
              {s.hero.title1}
              <br />
              <span className="hero-title-em">{s.hero.title2}</span>
            </h1>
            <p className="hero-sub">{s.hero.sub}</p>
            <div className="hero-cta">
              <A className="cta solid" href="/workbench">
                {s.hero.start}
                <CtaArrow />
              </A>
              <A className="cta" href="/workbench?tab=scan">
                {s.hero.scan}
                <CtaArrow />
              </A>
            </div>
            <p className="hero-honest">{s.hero.honest}</p>
            <p className="hero-demo">
              <A href="/workbench?demo=1">{s.hero.demo} →</A>
            </p>
          </div>
          <HeroCard data={landing} />
        </div>
      </header>

      <ProofBar data={landing} />
      <TechStrip />

      <section className="sect lesson" id="numbers" aria-labelledby="numbers-title">
        <SectHead id="numbers-title" label={s.lesson.label} note={s.lesson.note} />
        <LessonNumbers data={landing} />
        <div className="lesson-grid">
          <article className="lesson-copy">
            <span className="svc-mod">{s.lesson.caseStudy}</span>
            <h3 className="lesson-title">
              {s.lesson.title1} <em>{s.lesson.titleEm}</em> {s.lesson.title2}
            </h3>
            <p>{s.lesson.p}</p>
            <dl className="lesson-compare">
              <div>
                <dt>{s.lesson.wrongDt}</dt>
                <dd>{s.lesson.wrongDd}</dd>
              </div>
              <div>
                <dt>{s.lesson.withDt}</dt>
                <dd>{s.lesson.withDd}</dd>
              </div>
            </dl>
            <div className="formula">
              <span>B_max</span> = supply_cap × price_ceiling × c_factor
            </div>
            <A className="cta" href="/workbench?demo=1">
              {s.lesson.replay}
              <CtaArrow />
            </A>
          </article>
          <figure className="lesson-art">
            <div className="chart-bar">
              <span className="svc-mod">{s.lesson.chartTag}</span>
              <span className="chart-legend">
                <i className="dot src" /> {s.lesson.source}
                <i className="dot gold" /> {s.lesson.adapter}
              </span>
            </div>
            <CeilingChart />
            <dl className="stat-row">
              <div>
                <dt>{s.lesson.supplied}</dt>
                <dd>
                  13,003 <span className="unit">USTRY</span>
                </dd>
                <dd className="stat-note">{s.lesson.suppliedNote}</dd>
              </div>
              <div>
                <dt>{s.lesson.borrowedNo}</dt>
                <dd className="warn-ink">
                  1,000,196.70 <span className="unit">USDC</span>
                </dd>
                <dd className="stat-note">{s.lesson.borrowedNoNote}</dd>
              </div>
              <div>
                <dt>{s.lesson.maxWith}</dt>
                <dd className="gold-ink">
                  11,140.97 <span className="unit">USDC</span>
                </dd>
                <dd className="stat-note">{s.lesson.maxWithNote}</dd>
              </div>
            </dl>
          </figure>
        </div>
        <AttackStory data={landing} />
      </section>

      <section className="sect" id="how" aria-labelledby="how-title">
        <SectHead id="how-title" label={s.how.label} note={s.how.note} />
        <HowItWorks scenarioCount={landing.scenarioCount} />
      </section>

      <section className="sect" id="for" aria-labelledby="for-title" ref={forRef}>
        <SectHead id="for-title" label={s.forWho.label} note={s.forWho.note} />
        <div className="audience">
          {s.forWho.cards.map((a, i) => {
            const art = AUDIENCE_ART[i]!;
            return (
            <article key={a.title} className="card">
              <div className="audience-art">
                {art === 'card' && <RiskCardPanel card={demo.card} status={demo.card_} />}
                {art === 'params' && <ParamsPanel report={demo.report} status={demo.report_} />}
                {art === 'bound' && <BoundPanel notes={s.forWho.boundNotes} />}
              </div>
              <div className="card-body">
                <span className="chip">{a.role}</span>
                <h3>{a.title}</h3>
                <p>{a.text}</p>
                {art === 'bound' && demo.report && (() => {
                  const m = maxBorrowLine(demo.report);
                  return m ? (
                    <p className="card-stat">
                      <span>
                        {fmt(s.forWho.maxBorrow, { code: m.code })} <strong>≈ ${Math.round(m.usd / 1000)}k</strong>
                      </span>
                      <small>{m.formula} · {s.forWho.proposal}</small>
                    </p>
                  ) : null;
                })()}
                {art === 'bound' && (
                  <p className="card-link">
                    <a href="#trust-limits">{s.forWho.seeLimits}</a>
                  </p>
                )}
                <div className="card-foot">
                  <span>{s.forWho.uses}</span>
                  <strong>{a.uses}</strong>
                </div>
              </div>
            </article>
            );
          })}
        </div>
      </section>

      <section className="sect" id="services" aria-labelledby="services-title">
        <SectHead id="services-title" label={s.inside.label} note={s.inside.note} />
        <WhatsInside scenarioCount={landing.scenarioCount} />
      </section>

      <Trust />

      <Closing />
      </main>
      <SiteFooter />
    </>
  );
}
