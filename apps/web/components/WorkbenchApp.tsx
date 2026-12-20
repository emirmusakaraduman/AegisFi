'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RiskCard } from '@aegisfi/analyzer';
import type { RiskReport } from '@aegisfi/risk-engine';
import type { Applied } from '../lib/server/params.ts';
import { buildReport, reportFileName, reportHtml, REPORT_DISCLAIMER } from '../lib/report.ts';
import {
  DEFAULT_STATE,
  DEMO_STEPS,
  EXAMPLE_ASSUMPTIONS,
  clearSaved,
  demoNextStep,
  fromQuery,
  hasStateParams,
  loadSaved,
  lockReason,
  restoreCard,
  save,
  toQuery,
  type EditKey,
  type WorkbenchState,
} from '../lib/workbench-state.ts';
import { errorText, get, post } from './api.ts';
import { usd } from './format.ts';
import { SCENARIO_COUNT } from '../lib/scenarios.ts';
import { DeployScreen } from './DeployScreen.tsx';
import { GROUPS, ParamsScreen, rawText, rowValue, type Assumptions, type EditStrings } from './ParamsScreen.tsx';
import { ScanScreen, type ScanPrefill } from './ScanScreen.tsx';
import dynamic from 'next/dynamic';
import type { Sim } from './StressScreen.tsx';

// The stress-test screen carries the charts; it is fetched when step 3 is first opened.
const StressScreen = dynamic(() => import('./StressScreen.tsx').then((m) => m.StressScreen), { loading: () => <LoadingLine /> });
import { AnnouncerProvider, EmptyState, ErrorState, Skeleton, useAnnounce } from './states.tsx';
import { TokenScreen, analyzeBody, classConfirmed, type TokenForm } from './TokenScreen.tsx';
import { connectFreighter, freighterOnTestnet, type Wallet } from './wallet.ts';

const STEPS = ['Token & risk card', 'Parameters', 'Stress test', 'Deploy'] as const;
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

interface Health {
  checkedAt: string;
  endpoints: { id: string; label: string; ok: boolean }[];
}

interface AdapterLive {
  explorer: string;
  adapter: string;
  assets: { label: string; mode: 'Fixed' | 'Guarded'; priceUsd: number | null; ageSecs: number | null; ceilingUsd: number | null; state: 'fixed' | 'fresh' | 'aging' | 'stale' | 'none'; sourceWrittenAt: number | null }[];
  worst: 'fixed' | 'fresh' | 'aging' | 'stale' | 'none';
}

function ageText(s: number | null): string {
  if (s === null) return '';
  if (s < 90) return 'just now';
  if (s < 5_400) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3_600)} h ago`;
}

/** " Last price written 2 days ago (2026-12-15 10:04 UTC)." for the paused-feed message; empty when unknown. */
function writtenText(at: number | null): string {
  if (at === null) return '';
  const when = new Date(at * 1000).toISOString().slice(0, 16).replace('T', ' ');
  const age = ageText(Math.max(0, Math.floor(Date.now() / 1000) - at));
  return ` Last price written ${age} (${when} UTC).`;
}

export function WorkbenchApp() {
  return (
    <AnnouncerProvider>
      <Workbench />
    </AnnouncerProvider>
  );
}

/** The stress-test screen's loading line, in the chosen language. */
function LoadingLine() {
  return (
    <p className="muted" role="status">
      Loading the stress test…
    </p>
  );
}

function Workbench() {
  const announce = useAnnounce();
  const stepNames = STEPS;
  const [tab, setTab] = useState<'setup' | 'scan'>('setup');
  const [pool, setPool] = useState('');
  const [step, setStepState] = useState(0);
  const [form, setForm] = useState<TokenForm>({ network: DEFAULT_STATE.network, asset: DEFAULT_STATE.asset, assetClass: '', usesAegisAdapter: true, liquidatorAuthorizationPlanned: false });
  const [card, setCardState] = useState<RiskCard | null>(null);
  const [cardSource, setCardSource] = useState<'live' | 'saved'>('live');
  const [restoreNote, setRestoreNote] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [assumptions, setAssumptions] = useState<Assumptions>({ liquidationDays: 1, targetPoolSizeUsd: 1_000_000, referenceNavUsd: null, backstopUsd: null });
  const [report, setReport] = useState<RiskReport | null>(null);
  const [edits, setEdits] = useState<EditStrings>({});
  const [paramsOk, setParamsOk] = useState(false);
  const [applied, setApplied] = useState<Applied | null>(null);
  const [sim, setSim] = useState<Sim | null>(null);
  const [demo, setDemo] = useState(false);
  const [focusReplay, setFocusReplay] = useState(false);
  const [savedCardAt, setSavedCardAt] = useState<string | null>(null);
  const [restored, setRestored] = useState(false);
  const [wantStep, setWantStep] = useState<number | null>(null);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [busyRestore, setBusyRestore] = useState(false);

  // Wallet and services (the status bar)
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [walletProblem, setWalletProblem] = useState<string | null>(null);
  const [walletNetworkOk, setWalletNetworkOk] = useState<boolean | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  // null: still reading; 'error': the live adapter could not be read (the status bar then says so).
  const [adapterLive, setAdapterLive] = useState<AdapterLive | 'error' | null>(null);
  // The server writes a fresh testnet price first when the mock one is old (up to ~10 s): say so once the wait is noticeable.
  const [adapterSlow, setAdapterSlow] = useState(false);
  const [scanPrefill, setScanPrefill] = useState<ScanPrefill | null>(null);

  const classOk = classConfirmed(card);
  const request = card
    ? { card, ...assumptions, usesAegisAdapter: form.usesAegisAdapter, liquidatorAuthorizationPlanned: form.liquidatorAuthorizationPlanned || null, edits }
    : null;
  const ready = card !== null && classOk;
  const reachable = [true, ready, ready && paramsOk, ready && paramsOk];
  const shownStep = wantStep !== null && wantStep >= 2 && ready && !paramsOk ? 1 : reachable[step] ? step : 0;

  const setStep = (n: number, user = true) => {
    if (user) setWantStep(null);
    setStepState(n);
  };

  /** A card arrived (analysis, saved card, restore): reset what depended on the old one. */
  const setCard = (c: RiskCard | null, source?: 'live' | 'saved') => {
    setCardState(c);
    if (source) setCardSource(source);
    setAssumptions((a) => ({ ...a, referenceNavUsd: c?.plannedSetup.referenceNavUsd ?? null }));
    setReport(null);
    setApplied(null);
    setSim(null);
    setEdits({});
    setParamsOk(false);
  };

  const savedCard = () => get<RiskCard>('/api/example-card');
  /** The demo's card: the saved one with the setup answers the demo declares, so its verdict is decided from them. */
  const demoCard = () => get<RiskCard>('/api/example-card?demo=1');
  const confirmClass = (c: RiskCard, value: string): RiskCard => ({ ...c, assetClass: { value: value as RiskCard['assetClass']['value'], source: 'manual' } });

  // The saved card's date, for the "Demo uses the saved USTRY card from …" line and the offline button.
  useEffect(() => {
    savedCard().then((c) => setSavedCardAt(c.generatedAt)).catch(() => undefined);
  }, []);

  /* ------------------------------------------------ restore (URL first, then localStorage) */
  const startRef = useRef(false);
  useEffect(() => {
    if (startRef.current) return;
    startRef.current = true;
    const q = new URLSearchParams(window.location.search);
    let s: WorkbenchState = hasStateParams(q) ? fromQuery(q) : (() => { try { return loadSaved(window.localStorage); } catch { return null; } })() ?? DEFAULT_STATE;
    const tabFromUrl = q.get('tab') === 'scan';
    if (tabFromUrl) s = { ...s, tab: 'scan', pool: q.get('pool') ?? s.pool };
    setTab(s.tab);
    setPool(s.pool);
    const f: TokenForm = { network: s.network, asset: s.asset, assetClass: s.assetClass, usesAegisAdapter: s.usesAegisAdapter, liquidatorAuthorizationPlanned: s.liquidatorAuthorizationPlanned };
    setForm(f);
    setAssumptions({ liquidationDays: s.liquidationDays, targetPoolSizeUsd: s.targetPoolSizeUsd, referenceNavUsd: s.referenceNavUsd, backstopUsd: s.backstopUsd });
    setEdits(s.edits);
    const needsCard = s.tab === 'setup' && (s.step > 0 || s.saved || s.demo || s.assetClass !== '');
    if (!needsCard) {
      setStepState(0);
      setRestored(true);
      return;
    }
    setBusyRestore(true);
    announce('Restoring your setup');
    restoreCard<RiskCard>(s, { analyze: () => post<RiskCard>('/api/analyze', analyzeBody(f)), saved: s.demo ? demoCard : savedCard })
      .then(({ card: c, source, note }) => {
        const confirmedValue = s.demo ? (c.assetClass.value as string) : s.assetClass;
        const withClass = confirmedValue ? confirmClass(c, confirmedValue) : c;
        setCardState(withClass);
        setCardSource(source);
        setRestoreNote(note);
        if (s.demo) {
          setAssumptions({ ...EXAMPLE_ASSUMPTIONS, referenceNavUsd: c.plannedSetup.referenceNavUsd ?? EXAMPLE_ASSUMPTIONS.referenceNavUsd });
          setForm((x) => ({ ...x, usesAegisAdapter: true, liquidatorAuthorizationPlanned: true }));
          setEdits({});
          setDemo(true);
          setStepState(0);
          if (s.step > 0) setWantStep(s.step);
        } else {
          setAssumptions((a) => ({ ...a, referenceNavUsd: s.referenceNavUsd ?? c.plannedSetup.referenceNavUsd ?? null }));
          setStepState(0);
          if (confirmedValue && s.step > 0) setWantStep(s.step);
          if (confirmedValue) setForm((x) => ({ ...x, assetClass: confirmedValue }));
        }
        announce('Setup restored');
      })
      .catch((e) => setRestoreError(errorText(e)))
      .finally(() => {
        setBusyRestore(false);
        setRestored(true);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Go to the step the link asked for once its data is ready.
  useEffect(() => {
    if (wantStep === null) return;
    if (reachable[wantStep]) {
      setStepState(wantStep);
      setWantStep(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantStep, ready, paramsOk]);

  /* ------------------------------------------------ keep the URL and localStorage in step */
  const current: WorkbenchState = {
    tab,
    network: form.network,
    asset: form.asset,
    assetClass: card && classOk ? card.assetClass.value : '',
    usesAegisAdapter: form.usesAegisAdapter,
    liquidatorAuthorizationPlanned: form.liquidatorAuthorizationPlanned,
    step: wantStep ?? step,
    edits: edits as WorkbenchState['edits'],
    liquidationDays: assumptions.liquidationDays,
    targetPoolSizeUsd: assumptions.targetPoolSizeUsd,
    referenceNavUsd: assumptions.referenceNavUsd,
    backstopUsd: assumptions.backstopUsd,
    saved: cardSource === 'saved' && card !== null,
    demo,
    pool,
  };
  const currentKey = JSON.stringify(current);
  useEffect(() => {
    if (!restored) return;
    const q = toQuery(current).toString();
    try {
      window.history.replaceState(null, '', `${window.location.pathname}${q ? `?${q}` : ''}`);
    } catch {
      /* the URL stays as it is */
    }
    try {
      save(window.localStorage, current);
    } catch {
      /* storage blocked */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentKey, restored]);

  const startOver = () => {
    try {
      clearSaved(window.localStorage);
    } catch {
      /* nothing to clear */
    }
    setTab('setup');
    setPool('');
    setStepState(0);
    setWantStep(null);
    setForm({ network: DEFAULT_STATE.network, asset: DEFAULT_STATE.asset, assetClass: '', usesAegisAdapter: true, liquidatorAuthorizationPlanned: false });
    setCard(null, 'live');
    setAssumptions({ liquidationDays: 1, targetPoolSizeUsd: 1_000_000, referenceNavUsd: null, backstopUsd: null });
    setDemo(false);
    setRestoreNote(null);
    setRestoreError(null);
    announce('Started over');
  };

  /* ------------------------------------------------ announcements, focus, services, wallet */
  const firstStep = useRef(true);
  useEffect(() => {
    if (firstStep.current) {
      firstStep.current = false;
      return;
    }
    if (tab !== 'setup') return;
    announce(`Step ${shownStep + 1} of 4: ${STEPS[shownStep]}`);
    document.getElementById('wb-screen')?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownStep]);

  useEffect(() => {
    let live = true;
    const load = () =>
      get<Health>('/api/health')
        .then((h) => live && setHealth(h))
        .catch(() => live && setHealth({ checkedAt: new Date().toISOString(), endpoints: [] }));
    const loadAdapter = () =>
      get<AdapterLive>('/api/adapter-status')
        .then((a) => live && setAdapterLive(a))
        .catch(() => live && setAdapterLive('error'));
    load();
    loadAdapter();
    const slow = setTimeout(() => live && setAdapterSlow(true), 2_000);
    const ta = setInterval(loadAdapter, 60_000);
    const t = setInterval(load, 60_000);
    return () => {
      live = false;
      clearTimeout(slow);
      clearInterval(t);
      clearInterval(ta);
    };
  }, []);

  // Freighter's network can change after connecting: look again when the window gets focus.
  useEffect(() => {
    if (!wallet || wallet.kind !== 'freighter') {
      setWalletNetworkOk(null);
      return;
    }
    const check = () => freighterOnTestnet().then(setWalletNetworkOk);
    check();
    window.addEventListener('focus', check);
    return () => window.removeEventListener('focus', check);
  }, [wallet]);

  const analysisEndpoints = health?.endpoints.filter((e) => e.id.endsWith(form.network)) ?? [];
  const offline = health !== null && (health.endpoints.length === 0 || analysisEndpoints.some((e) => !e.ok));

  const [connecting, setConnecting] = useState(false);
  const connectWalletFromBar = async () => {
    if (connecting) return;
    setConnecting(true);
    setWalletProblem(null);
    try {
      const w = await connectFreighter();
      setWallet(w);
      announce('Wallet connected');
    } catch (e) {
      setWalletProblem(e instanceof Error ? e.message : String(e));
      announce('The wallet could not be connected');
    } finally {
      setConnecting(false);
    }
  };
  const disconnectWallet = () => {
    setWallet(null);
    setWalletProblem(null);
    setWalletNetworkOk(null);
  };

  /* ------------------------------------------------ demo */
  const startDemo = async () => {
    setBusyRestore(true);
    setRestoreError(null);
    announce('Starting the YieldBlox demo');
    try {
      const c = await demoCard();
      setForm((f) => ({ ...f, network: 'mainnet', asset: c.input, assetClass: c.assetClass.value as string, usesAegisAdapter: true, liquidatorAuthorizationPlanned: true }));
      setCardState(confirmClass(c, c.assetClass.value as string));
      setCardSource('saved');
      setAssumptions({ ...EXAMPLE_ASSUMPTIONS, referenceNavUsd: c.plannedSetup.referenceNavUsd ?? EXAMPLE_ASSUMPTIONS.referenceNavUsd });
      setReport(null);
      setApplied(null);
      setSim(null);
      setEdits({});
      setParamsOk(false);
      setWantStep(null);
      setDemo(true);
      setStepState(0);
      setTab('setup');
    } catch (e) {
      setRestoreError(errorText(e));
    } finally {
      setBusyRestore(false);
    }
  };

  // The demo walks steps 1 → 3 as each one's data is ready. It never opens the deploy step by itself:
  // that one asks for a signature, so only the user may go there.
  useEffect(() => {
    if (!demo) return;
    const next = demoNextStep(step, { card: ready, params: paramsOk, stress: sim !== null });
    if (next === step) return;
    const t = setTimeout(() => {
      setStepState(next);
      if (next === 2) setFocusReplay(true);
    }, 1500);
    return () => clearTimeout(t);
  }, [demo, step, ready, paramsOk, sim]);

  /** Answers given after the analysis (adapter, liquidator authorization, NAV) re-decide the card's verdict on the server. */
  const answersKey = JSON.stringify([form.usesAegisAdapter, form.liquidatorAuthorizationPlanned, assumptions.referenceNavUsd]);
  useEffect(() => {
    if (!card || !classOk) return;
    const s = card.plannedSetup;
    const same = s.usesAegisAdapter === form.usesAegisAdapter && s.liquidatorAuthorizationPlanned === (form.liquidatorAuthorizationPlanned ? true : null) && (s.referenceNavUsd ?? null) === (assumptions.referenceNavUsd ?? null);
    if (same) return;
    let live = true;
    post<RiskCard>('/api/recheck', { card, usesAegisAdapter: form.usesAegisAdapter, liquidatorAuthorizationPlanned: form.liquidatorAuthorizationPlanned ? true : null, referenceNavUsd: assumptions.referenceNavUsd })
      .then((c) => {
        if (!live) return;
        // Only the verdict side changes; the class the user confirmed stays.
        setCardState((old) => (old ? { ...old, plannedSetup: c.plannedSetup, redLines: c.redLines, warnings: c.warnings, verdict: c.verdict } : old));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [answersKey, classOk, card?.input]);

  /** "Use offline data": load the saved card into step 1. */
  const loadSavedCard = async () => {
    try {
      const c = await savedCard();
      setForm((f) => ({ ...f, network: 'mainnet', asset: c.input }));
      setCard(c, 'saved');
      setTab('setup');
      setStepState(0);
      announce('Saved USTRY card loaded');
    } catch (e) {
      setRestoreError(errorText(e));
    }
  };

  const selectTab = (t: 'setup' | 'scan') => {
    setTab(t);
    announce(t === 'scan' ? 'Scan pools' : 'Set up a guarded pool');
  };

  /** Arrow keys, Home and End move between the two tabs (WAI-ARIA tabs pattern). */
  const onTabKey = (e: { key: string; preventDefault(): void }) => {
    const order = ['setup', 'scan'] as const;
    const i = order.indexOf(tab);
    const next = e.key === 'ArrowRight' ? order[(i + 1) % 2] : e.key === 'ArrowLeft' ? order[(i + 1) % 2] : e.key === 'Home' ? order[0] : e.key === 'End' ? order[1] : null;
    if (!next) return;
    e.preventDefault();
    selectTab(next);
    document.getElementById(`wb-tab-${next}`)?.focus();
  };

  const openPool = useCallback((p: string) => setPool(p), []);

  /** Scan → setup: start a fresh setup for the collateral asset the scan found (analysis only; nothing is signed). */
  const protectAsset = (asset: string, network: 'mainnet' | 'testnet') => {
    setForm({ network, asset, assetClass: '', usesAegisAdapter: true, liquidatorAuthorizationPlanned: false });
    setCard(null, 'live');
    setDemo(false);
    setRestoreNote(null);
    setRestoreError(null);
    setStepState(0);
    setWantStep(null);
    selectTab('setup');
    const code = asset.split(':')[0] || '';
    announce(code ? `Set up a guarded pool for ${code}: run the analysis in step 1` : 'Set up a guarded pool: enter a token in step 1');
  };

  /** Setup → scan: open the scan tab with the new pool filled in. */
  const scanNewPool = (poolId: string) => {
    setScanPrefill((p) => ({ network: 'testnet', pool: poolId, nonce: (p?.nonce ?? 0) + 1 }));
    selectTab('scan');
  };

  const needsHint = (i: number) => lockReason(i, { card: card !== null, classConfirmed: classOk, params: paramsOk });
  const done = [ready, paramsOk, sim !== null, false];

  return (
    <div className="wb">
      <header className="wb-head">
        <div>
          <h1>Workbench</h1>
          <p className="muted">Analyze a token, tune the Blend parameters, stress-test them and deploy on testnet, or grade a pool that already exists.</p>
        </div>
        <button type="button" onClick={startOver}>
          Start over
        </button>
      </header>

      <StatusBar network={form.network} wallet={wallet} onConnect={connectWalletFromBar} onDisconnect={disconnectWallet} connecting={connecting} walletProblem={walletProblem} walletNetworkOk={walletNetworkOk} health={health} offline={offline} onUseSaved={loadSavedCard} adapter={adapterLive} adapterSlow={adapterSlow} />

      <div className="modes wb-tabs" role="tablist" aria-label={'What to do'}>
        <button type="button" role="tab" id="wb-tab-setup" aria-selected={tab === 'setup'} aria-controls="wb-panel" tabIndex={tab === 'setup' ? 0 : -1} className={`mode ${tab === 'setup' ? 'active' : ''}`} onClick={() => selectTab('setup')} onKeyDown={onTabKey}>
          Set up a guarded pool
        </button>
        <button type="button" role="tab" id="wb-tab-scan" aria-selected={tab === 'scan'} aria-controls="wb-panel" tabIndex={tab === 'scan' ? 0 : -1} className={`mode ${tab === 'scan' ? 'active' : ''}`} onClick={() => selectTab('scan')} onKeyDown={onTabKey}>
          Scan pools
        </button>
      </div>

      <div id="wb-panel" role="tabpanel" aria-labelledby={tab === 'setup' ? 'wb-tab-setup' : 'wb-tab-scan'}>
        {tab === 'scan' && <ScanScreen pool={pool} onPool={openPool} onProtect={protectAsset} prefill={scanPrefill} />}
        {tab === 'setup' && (
          <div className="wb-grid">
            <nav className="wb-steps" aria-label={'Steps'}>
              <ol>
                {stepNames.map((label, i) => {
                  const why = reachable[i] ? '' : needsHint(i);
                  const id = `wb-step-why-${i}`;
                  return (
                    <li key={label}>
                      <button type="button" className={`wb-step ${i === shownStep ? 'active' : ''} ${done[i] ? 'done' : ''}`} disabled={!reachable[i]} aria-current={i === shownStep ? 'step' : undefined} aria-describedby={why ? id : undefined} onClick={() => setStep(i)}>
                        <span className="wb-step-n" aria-hidden="true">{done[i] ? '✓' : i + 1}</span>
                        <span className="wb-step-t">
                          <span className="wb-step-label">{label}</span>
                          <span className="wb-step-state" id={id}>
                            {i === shownStep ? 'Current' : why || (done[i] ? 'Done' : 'Ready')}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ol>
            </nav>

            <div className="wb-screen" id="wb-screen" tabIndex={-1} role="region" aria-label={`Step ${shownStep + 1}: ${STEPS[shownStep]}`}>
              {demo && <DemoBanner step={shownStep} savedCardAt={savedCardAt ?? card?.generatedAt ?? null} done={done} onStop={() => setDemo(false)} onDeploy={() => setStep(3)} canDeploy={!!reachable[3] && shownStep === 2} />}
              {!demo && shownStep === 0 && !card && (
                <div className="panel demo-intro">
                  <h2>Try it in one click</h2>
                  <p className="muted">The YieldBlox demo loads the saved USTRY card (offline), fills steps 1–3 and shows the 22 Feb 2026 attack with and without the adapter. It never signs anything.</p>
                  <div className="row">
                    <button type="button" className="primary" onClick={startDemo} disabled={busyRestore}>
                      Run the YieldBlox demo
                    </button>
                  </div>
                </div>
              )}
              {restoreError && <ErrorState error={restoreError} onRetry={() => { setRestoreError(null); void startDemo(); }} retryLabel={'Load the saved card'} />}
              {restoreNote && (
                <p className="warning-box" role="status">
                  {restoreNote}
                </p>
              )}
              {busyRestore && <Skeleton label={'Restoring your setup'} lines={3} />}

              {shownStep === 0 && !busyRestore && (
                <TokenScreen
                  savedCardAt={savedCardAt}
                  offline={offline}
                  form={form}
                  setForm={setForm}
                  card={card}
                  setCard={setCard}
                  onNext={() => setStep(1)}
                />
              )}

              {/* Mounted as soon as the class is confirmed (hidden on other steps) so the parameters, B_max and the summary are ready. */}
              {ready && request && (
                <div hidden={shownStep !== 1}>
                  <ParamsScreen request={request} assumptions={assumptions} setAssumptions={setAssumptions} report={report} setReport={setReport} edits={edits} setEdits={setEdits} setValid={setParamsOk} onApplied={setApplied} onNext={() => setStep(2)} />
                </div>
              )}
              {shownStep === 1 && !ready && <EmptyState title={'Analyze a token first'}>The parameters are built from the risk card. Go back to step 1.</EmptyState>}

              {shownStep === 2 && request && (
                <>
                  <StressScreen request={request} focusReplay={focusReplay} onReplayShown={() => setFocusReplay(false)} onResult={setSim} highlightReplay={demo} onNext={() => setStep(3)} />
                  {sim && applied && report && <ReportPanel card={card!} cardSource={cardSource} report={report} applied={applied} edits={edits} assumptions={assumptions} sim={sim} />}
                </>
              )}
              {shownStep === 3 && request && (
                <>
                  {demo && (
                    <p className="warning-box" role="status">
                      Deploy is signed in your wallet. The demo stops here and never signs for you.
                    </p>
                  )}
                  <DeployScreen request={request} wallet={wallet} setWallet={setWallet} onWalletProblem={setWalletProblem} onScanPool={scanNewPool} />
                </>
              )}
            </div>

            <aside className="wb-summary" aria-label={'Your setup'} tabIndex={0}>
              <button type="button" className="wb-summary-toggle" aria-expanded={summaryOpen} aria-controls="wb-summary-body" onClick={() => setSummaryOpen((o) => !o)}>
                Your setup {applied ? `· B_max ${usd(applied.derived.maxBorrowUsd, 0)}` : ''} <span aria-hidden="true">{summaryOpen ? '−' : '+'}</span>
              </button>
              <div id="wb-summary-body" className={`wb-summary-body ${summaryOpen ? 'open' : ''}`}>
                <Summary card={card} cardSource={cardSource} classOk={classOk} report={report} applied={applied} edits={edits} sim={sim} />
              </div>
            </aside>
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- Status bar */

function StatusBar({ network, wallet, onConnect, onDisconnect, connecting, walletProblem, walletNetworkOk, health, offline, onUseSaved, adapter, adapterSlow }: { network: string; wallet: Wallet | null; onConnect: () => void; onDisconnect: () => void; connecting: boolean; walletProblem: string | null; walletNetworkOk: boolean | null; health: Health | null; offline: boolean; onUseSaved: () => void; adapter: AdapterLive | 'error' | null; adapterSlow: boolean }) {
  const guarded = adapter && adapter !== 'error' ? adapter.assets.filter((a) => a.mode === 'Guarded') : [];
  const wrong = walletNetworkOk === false || (walletProblem !== null && /switch it to testnet/i.test(walletProblem));
  const down = health?.endpoints.filter((e) => !e.ok) ?? [];
  return (
    <div className="wb-status" role="region" aria-label={'Status'}>
      <span>
        <b>Network</b> Analysis: {network}
        {network === 'mainnet' ? ' (read only)' : ''} · Deploy: testnet
      </span>
      <span role="status" className={wrong ? 'warn-text' : wallet ? 'is-on' : ''}>
        <b>Wallet</b> {wallet && !wrong ? `connected ${short(wallet.address)}` : wrong ? 'wrong network: switch Freighter to Testnet' : 'not connected'}
        {!wallet ? (
          <>
            {' '}
            <button type="button" className="primary" disabled={connecting} onClick={onConnect}>
              {connecting ? 'Connecting…' : 'Connect wallet'}
            </button>
          </>
        ) : (
          <>
            {' '}
            <button type="button" className="link" onClick={onDisconnect}>
              Disconnect
            </button>
          </>
        )}
        {walletProblem && !wrong && <span className="warn-text"> · {walletProblem}</span>}
      </span>
      <span role="status" className={offline ? 'warn-text' : ''}>
        <b>Services</b>{' '}
        {health === null ? 'checking…' : health.endpoints.length === 0 ? 'unknown' : down.length === 0 ? 'Horizon and Soroban RPC reachable' : `unreachable: ${down.map((d) => d.label).join(', ')}`}
        {offline && (
          <>
            {' '}
            <button type="button" className="link" onClick={onUseSaved}>
              Use offline data
            </button>
          </>
        )}
      </span>
      <span role="status" className={adapter === 'error' ? 'warn-text' : ''}>
        <b>Adapter</b>{' '}
        {adapter === null
          ? adapterSlow
            ? 'Refreshing the testnet price…'
            : 'checking…'
          : adapter === 'error'
            ? 'live adapter not readable here'
            : guarded.length === 0
              ? 'no guarded asset yet'
              : guarded.map((a, i) => (
                  <span key={a.label} className="wb-adapter-asset">
                    {i > 0 ? ' · ' : ''}
                    {a.priceUsd === null
                      ? `${a.label}: testnet mock feed paused. The deployed pool waits for a fresh price.${writtenText(a.sourceWrittenAt)}`
                      : `${a.label} $${a.priceUsd.toFixed(3)}, ${ageText(a.ageSecs)}${a.state === 'stale' ? ', STALE' : ''}${a.ceilingUsd ? `, ceiling $${a.ceilingUsd.toFixed(3)}` : ''}`}
                  </span>
                ))}
      </span>
    </div>
  );
}

/* ---------------------------------------------------------------- Demo banner */

function DemoBanner({ step, savedCardAt, done, onStop, onDeploy, canDeploy }: { step: number; savedCardAt: string | null; done: boolean[]; onStop: () => void; onDeploy: () => void; canDeploy: boolean }) {
  const steps = DEMO_STEPS;
  return (
    <div className="panel demo-banner" role="region" aria-label={'YieldBlox demo'}>
      <div className="card-head">
        <h2>YieldBlox demo</h2>
        <button type="button" className="link" onClick={onStop}>
          Stop the demo
        </button>
      </div>
      <p className="note-line">{`Demo uses the saved USTRY card from ${savedCardAt ? savedCardAt.slice(0, 10) : 'the repository'}. No live data is read and nothing is signed.`}</p>
      <ol className="demo-steps">
        {steps.map((d, i) => (
          <li key={d.title} className={i === step ? 'current' : done[i] ? 'done' : ''} aria-current={i === step ? 'step' : undefined}>
            <b>{done[i] ? '✓ ' : ''}{d.title}</b>
            {i === step && <span className="muted"> {d.text}</span>}
          </li>
        ))}
      </ol>
      {canDeploy && (
        <button type="button" onClick={onDeploy}>
          Continue to deploy (you sign in your wallet)
        </button>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- Summary ("Your setup") */

function Summary({ card, cardSource, classOk, report, applied, edits, sim }: { card: RiskCard | null; cardSource: 'live' | 'saved'; classOk: boolean; report: RiskReport | null; applied: Applied | null; edits: EditStrings; sim: Sim | null }) {
  if (!card)
    return (
      <EmptyState title={'Nothing chosen yet'}>Analyze a token, or run the demo. Your choices appear here as you go.</EmptyState>
    );
  const rec = report?.recommendations ?? null;
  const changed = new Set<string>(applied?.changed ?? []);
  const yb = sim?.scenarios.find((s) => s.id === 'yieldblox');
  const borrow = (id: string) => {
    const b = yb?.variants.find((v) => v.id === id)?.extra?.['borrowUsd'];
    return typeof b === 'number' ? b : null;
  };
  return (
    <div className="wb-summary-inner">
      <h2>Your setup</h2>
      <h3>Token</h3>
      <p>
        <b>{card.token.code ?? card.token.symbol ?? 'Token'}</b> <span className="muted small">{card.network}</span>
        <br />
        <span className={`badge ${card.verdict.status === 'NOT_ELIGIBLE' ? 'bad' : card.verdict.status === 'NEEDS_INPUT' ? 'warn' : 'good'}`}>{card.verdict.status.replaceAll('_', ' ')}</span>
      </p>
      <p className="muted small">
        {cardSource === 'saved' ? `Saved card from ${card.generatedAt.slice(0, 10)}` : `Read ${card.generatedAt.slice(0, 10)}`} · class {card.assetClass.value.replaceAll('_', ' ')}
        {classOk ? ' (confirmed)' : ' (not confirmed)'}
      </p>
      {report && (
        <p className="small">
          Risk engine: <b>{report.verdict.status.replaceAll('_', ' ')}</b>
        </p>
      )}
      {rec && report && (
        <>
          <h3>Parameters</h3>
          <dl className="wb-params" aria-label={'Recommended and your parameter values'}>
            {GROUPS.flatMap((g) => g.rows).map((row) => {
              const r = row.recommended(rec, report);
              const mine = edits[row.key as EditKey];
              const isChanged = changed.has(row.key);
              return (
                <div key={row.key} className={isChanged ? 'changed' : ''}>
                  <dt>{row.label}</dt>
                  <dd className="rec mono" title={rawText(row, r)}>
                    <span className="k">Recommended</span> {rowValue(row, r)}
                  </dd>
                  {isChanged && (
                    <dd className="mine mono" title={rawText(row, Number(mine))}>
                      <span className="k">Yours</span> {Number.isFinite(Number(mine)) ? rowValue(row, Number(mine)) : mine}
                      <span className="sr-only"> (changed)</span> ★
                    </dd>
                  )}
                </div>
              );
            })}
          </dl>
          <p className="muted small">★ = changed from the recommendation.</p>
        </>
      )}
      {applied && (
        <>
          <h3>B_max</h3>
          <p className="wb-big">{usd(applied.derived.maxBorrowUsd)}</p>
          <p className="muted small">the most anyone can borrow against this token</p>
          {applied.errors.length > 0 && <p className="error small">{`${applied.errors.length} parameter error${applied.errors.length === 1 ? '' : 's'}: fix them in step 2.`}</p>}
        </>
      )}
      {sim && (
        <>
          <h3>Stress test</h3>
          <p className="small">
            {`${SCENARIO_COUNT} scenarios run. YieldBlox replay: ${borrow('yieldblox-raw') !== null ? usd(borrow('yieldblox-raw')!) : '–'} borrowed without the adapter, ${borrow('yieldblox-aegis-typical-band') !== null ? usd(borrow('yieldblox-aegis-typical-band')!) : '–'} with it.`}
          </p>
        </>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- Report download */

let lastDownload = 0;
/** Saves one file. A second call within 1.5 s (a double click, a repeated event) is ignored, so the same report is never saved twice. */
function download(name: string, mime: string, text: string): boolean {
  const now = Date.now();
  if (now - lastDownload < 1500) return false;
  lastDownload = now;
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return true;
}

function ReportPanel(props: { card: RiskCard; cardSource: 'live' | 'saved'; report: RiskReport; applied: Applied; edits: EditStrings; assumptions: Assumptions; sim: Sim }) {
  const announce = useAnnounce();
  const make = () =>
    buildReport({ card: props.card, cardSource: props.cardSource, recommended: props.report, applied: props.applied, edits: props.edits, assumptions: props.assumptions, sim: props.sim, generatedAt: new Date().toISOString() });
  return (
    <div className="panel">
      <h2>Report</h2>
      <p className="muted">The risk card, every recommended parameter with its reason, your changes, B_max, the stress-test results, the date and the data sources.</p>
      <div className="row">
        <button
          type="button"
          className="primary"
          onClick={() => {
            const r = make();
            if (download(reportFileName(r, 'json'), 'application/json', JSON.stringify(r, null, 2))) announce('JSON report downloaded');
          }}
        >
          Download report (JSON)
        </button>
        <button
          type="button"
          onClick={() => {
            const r = make();
            if (download(reportFileName(r, 'html'), 'text/html', reportHtml(r))) announce('Printable report downloaded');
          }}
        >
          Download printable report (HTML)
        </button>
      </div>
      <p className="muted small">Open the HTML file and use your browser's Print → Save as PDF.</p>
      <p className="grade-note">{REPORT_DISCLAIMER}</p>
    </div>
  );
}

