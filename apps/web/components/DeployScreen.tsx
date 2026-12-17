'use client';
import { useEffect, useState } from 'react';
import type { Derived } from '../lib/server/params.ts';
import type { Plan, PoolStatusView, Prepared, SetupInfo } from '../lib/server/setup.ts';

type PlanResponse = { plan: Plan; planHash: string; derived: Derived; warnings: string[] };
const ADAPTER_FIELDS = ['ref_price', 'cap_bps', 'hard_band_bps', 'low_band_bps', 'window_secs', 'max_age_secs', 'max_ref_step_bps', 'min_ref_interval_secs'] as const;
import { errorText, get, post } from './api.ts';
import { num, pct, price, short, units7, usd } from './format.ts';
import type { Request } from './ParamsScreen.tsx';
import { TESTNET_PASSPHRASE, connectFreighter, devWallet, freighterOnTestnet, type Wallet } from './wallet.ts';
import { ErrorState, Skeleton, useAnnounce } from './states.tsx';
import { Gl } from './Plain.tsx';
import { STEP_TITLES_TR, signingSummary } from '../lib/signing.ts';
import { useI18n, useL, useT } from '../lib/i18n.tsx';
import { EMPTY_PROGRESS, PROGRESS_SCHEMA, type Progress, type StepId } from '../lib/setup-progress.ts';
import { loadVersioned, saveVersioned } from '../lib/storage.ts';
import { expectedSetupTx } from '../lib/tx-expect.ts';
import { CopyValue } from './CopyValue.tsx';
import type { DeploymentView } from '../lib/server/deployment.ts';
import { signVerified } from './sign-verified.ts';
import { InspectDeployment } from './InspectDeployment.tsx';

const STEPS: { id: StepId; title: string; by: 'wallet' | 'service' | 'friendbot' }[] = [
  { id: 'fund', title: 'Fund your account with testnet XLM', by: 'friendbot' },
  { id: 'deploy', title: 'Deploy the pool: oracle = AegisFi adapter, you as admin', by: 'wallet' },
  { id: 'queue-usdc', title: 'Queue the USDC reserve', by: 'wallet' },
  { id: 'set-usdc', title: 'Set the USDC reserve', by: 'wallet' },
  { id: 'queue-rwa', title: 'Queue the RWA reserve', by: 'wallet' },
  { id: 'set-rwa', title: 'Set the RWA reserve', by: 'wallet' },
  { id: 'fund-lp', title: 'Receive BLND:USDC LP tokens for the backstop', by: 'service' },
  { id: 'deposit', title: 'Deposit the LP into the backstop (activation threshold)', by: 'wallet' },
  { id: 'authorize', title: 'Issuer authorizes the pool to hold the RWA', by: 'service' },
  { id: 'activate', title: 'Activate the pool', by: 'wallet' },
];
const BY_LABEL = { wallet: 'your wallet signs', service: 'AegisFi testnet service', friendbot: 'friendbot' } as const;
const BY_LABEL_TR = { wallet: 'cüzdanın imzalar', service: 'AegisFi testnet servisi', friendbot: 'friendbot' } as const;


/**
 * Progress is saved per wallet AND per plan: after a parameter change the app
 * starts a new pool instead of resuming one built with other parameters.
 */
const storageKey = (address: string, planHash: string) => `aegisfi.setup.${address}.${planHash.slice(0, 32)}`;

export function DeployScreen({ request, wallet, setWallet, onWalletProblem, onScanPool }: { request: Request; wallet: Wallet | null; setWallet: (w: Wallet | null) => void; onWalletProblem?: (message: string | null) => void; onScanPool?: (pool: string) => void }) {
  const announce = useAnnounce();
  const L = useL();
  const { txCheck } = useT();
  const tr = L('en', 'tr') === 'tr';
  const stepTitle = (s: (typeof STEPS)[number]) => (tr ? (STEP_TITLES_TR[s.id] ?? s.title) : s.title);
  const [info, setInfo] = useState<SetupInfo | null>(null);
  const [plan, setPlan] = useState<PlanResponse | null>(null);
  const [signing, setSigning] = useState<string | null>(null);
  const [recovering, setRecovering] = useState(false);
  const [recoverNote, setRecoverNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Set when the server has no testnet stack (a hosted copy): the screen then only shows the plan.
  const [readOnly, setReadOnly] = useState<string | null>(null);
  const [account, setAccount] = useState<PoolStatusView['account'] | null>(null);
  const [progress, setProgress] = useState<Progress>(EMPTY_PROGRESS());
  const [running, setRunning] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [final, setFinal] = useState<PoolStatusView['pool']>(null);
  // No Freighter, or it is on another network: the read-only inspect option moves to the front.
  const [noFreighter, setNoFreighter] = useState(false);
  // The deployed adapter's address from artifacts/deployment.json, for a copy that holds no .env (the hosted site).
  const [deployedAdapter, setDeployedAdapter] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    // true = testnet; false = another network; null = Freighter does not answer.
    freighterOnTestnet().then((ok) => live && setNoFreighter(ok !== true));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    get<SetupInfo>('/api/setup/info').then(setInfo).catch((e) => setReadOnly(errorText(e)));
    get<DeploymentView>('/api/deployment?live=0').then((d) => setDeployedAdapter(d.items.find((i) => i.key === 'aegisAdapter')?.id ?? null)).catch(() => undefined);
    post<PlanResponse>('/api/setup/plan', request).then(setPlan).catch((e) => setError(errorText(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!wallet || !plan) return;
    // Validated on read: a corrupt or old-format value is cleared and the setup starts clean.
    const saved = loadVersioned(localStorage, storageKey(wallet.address, plan.planHash), PROGRESS_SCHEMA);
    // A step left "running" was interrupted: run it again (deploy is safe to retry, its salt is fixed).
    if (saved) for (const k of Object.keys(saved.steps) as StepId[]) if (saved.steps[k]?.status === 'running') delete saved.steps[k];
    setProgress(saved ?? EMPTY_PROGRESS());
    setFinal(null);
    setRecoverNote(null);
    refreshAccount(wallet.address);
  }, [wallet, plan]);

  const save = (p: Progress) => {
    setProgress(p);
    if (wallet && plan) saveVersioned(localStorage, storageKey(wallet.address, plan.planHash), PROGRESS_SCHEMA, p);
  };

  /** Ask the server for the pool this wallet deployed with this plan (the deploy's answer was lost). */
  const recoverPool = async () => {
    if (!wallet || !plan) return;
    setRecovering(true);
    setRecoverNote(null);
    try {
      const r = await post<{ pool: string | null; hash: string | null; detail: string }>('/api/setup/recover', { address: wallet.address, plan: plan.plan });
      if (r.pool) {
        const done = (id: StepId) => progress.steps[id]?.status === 'done';
        save({
          pool: r.pool,
          steps: { ...progress.steps, fund: done('fund') ? progress.steps.fund! : { status: 'done', detail: L('account exists', 'hesap mevcut') }, deploy: { status: 'done', hash: r.hash, detail: L('recovered from the wallet history', 'cüzdan geçmişinden kurtarıldı') } },
        });
      }
      setRecoverNote(r.pool ? L(`Found pool ${r.pool}. Continue the setup from the next step.`, `Havuz bulundu: ${r.pool}. Kuruluma sonraki adımdan devam et.`) : r.detail);
    } catch (e) {
      setRecoverNote(errorText(e));
    }
    setRecovering(false);
  };
  const refreshAccount = (address: string) => post<PoolStatusView>('/api/setup/status', { address }).then((s) => setAccount(s.account)).catch(() => undefined);

  const connect = async (fn: () => Promise<Wallet>) => {
    setError(null);
    onWalletProblem?.(null);
    try {
      const w = await fn();
      setWallet(w);
      announce(L('Wallet connected', 'Cüzdan bağlandı'));
    } catch (e) {
      setError(errorText(e));
      onWalletProblem?.(errorText(e));
      announce(L('The wallet could not be connected', 'Cüzdan bağlanamadı'));
    }
  };

  const runStep = async (id: StepId, p: Progress, w: Wallet, pl: Plan): Promise<Progress> => {
    const by = STEPS.find((s) => s.id === id)!.by;
    if (id === 'fund') {
      const r = await post<{ funded: boolean }>('/api/setup/fund', { address: w.address });
      return { ...p, steps: { ...p.steps, fund: { status: 'done', detail: r.funded ? L('funded by friendbot', 'friendbot doldurdu') : L('already funded', 'zaten dolu') } } };
    }
    if (by === 'service') {
      if (!info?.servicesEnabled) throw new Error(L('This step needs the local testnet services: set AEGIS_WEB_TESTNET_SERVICES=1 in .env and restart the app.', 'Bu adım yerel testnet servislerini ister: .env içinde AEGIS_WEB_TESTNET_SERVICES=1 yap ve uygulamayı yeniden başlat.'));
      if (id === 'fund-lp') {
        const r = await post<{ hashes: string[]; lp: string }>('/api/setup/service', { action: 'fund-lp', address: w.address });
        return { ...p, steps: { ...p.steps, [id]: { status: 'done', hash: r.hashes.at(-1) ?? null, detail: L(`you hold ${num(units7(r.lp))} LP`, `${num(units7(r.lp))} LP\'in var`) } } };
      }
      const r = await post<{ hash: string | null }>('/api/setup/service', { action: 'authorize', pool: p.pool });
      return { ...p, steps: { ...p.steps, [id]: { status: 'done', hash: r.hash, detail: r.hash ? 'set_authorized(pool, true)' : L('already authorized', 'zaten yetkili') } } };
    }
    const prepared = await post<Prepared>('/api/setup/prepare', { step: id, address: w.address, plan: pl, pool: p.pool });
    // The page re-reads the XDR itself before the wallet sees it: the server is not trusted to build it.
    const want = info ? expectedSetupTx(id, { networkPassphrase: TESTNET_PASSPHRASE, address: w.address, stack: info.stack, plan: pl, pool: p.pool }) : null;
    if (want) setSigning(`${want.fn}() on ${short(want.contract)} · ${short(want.source)}`);
    let signed: string;
    try {
      signed = await signVerified(w, prepared, want, txCheck);
    } finally {
      setSigning(null);
    }
    const res = await post<{ hash: string; value: unknown }>('/api/setup/submit', { xdr: signed });
    const next: Progress = { ...p, steps: { ...p.steps, [id]: { status: 'done', hash: res.hash, detail: prepared.summary } } };
    if (id === 'deploy') {
      if (typeof res.value !== 'string' || !/^C[A-Z2-7]{55}$/.test(res.value)) throw new Error(L(`deploy returned no pool address (${String(res.value)}); check tx ${res.hash}`, `deploy havuz adresi döndürmedi (${String(res.value)}); işlemi kontrol et: ${res.hash}`));
      next.pool = res.value;
    }
    return next;
  };

  const start = async () => {
    if (!wallet || !plan) return;
    setRunning(true);
    setError(null);
    let p = progress;
    for (const s of STEPS) {
      if (p.steps[s.id]?.status === 'done') continue;
      p = { ...p, steps: { ...p.steps, [s.id]: { status: 'running' } } };
      save(p);
      try {
        announce(`${stepTitle(s)}: ${s.by === 'wallet' ? L('waiting for your signature', 'imzanı bekliyor') : L('running', 'çalışıyor')}`);
        p = await runStep(s.id, p, wallet, plan.plan);
        save(p);
        announce(`${stepTitle(s)}: ${L('done', 'tamam')}`);
      } catch (e) {
        p = { ...p, steps: { ...p.steps, [s.id]: { status: 'error', detail: errorText(e) } } };
        save(p);
        announce(`${stepTitle(s)}: ${L('failed', 'başarısız')}`);
        setRunning(false);
        return;
      }
    }
    try {
      const st = await post<PoolStatusView>('/api/setup/status', { address: wallet.address, pool: p.pool, plan: plan.plan });
      setFinal(st.pool);
      setAccount(st.account);
    } catch (e) {
      setError(errorText(e));
    }
    setRunning(false);
  };

  const reset = () => {
    if (!wallet) return;
    if (plan) localStorage.removeItem(storageKey(wallet.address, plan.planHash));
    setProgress(EMPTY_PROGRESS());
    setFinal(null);
  };

  // A finished setup reopened later: show the on-chain check again.
  useEffect(() => {
    if (!wallet || !plan || final || running || !progress.pool) return;
    if (!STEPS.every((s) => progress.steps[s.id]?.status === 'done')) return;
    post<PoolStatusView>('/api/setup/status', { address: wallet.address, pool: progress.pool, plan: plan.plan })
      .then((st) => setFinal(st.pool))
      .catch((e) => setError(errorText(e)));
  }, [wallet, plan, progress, final, running]);

  const ex = info?.explorer ?? 'https://stellar.expert/explorer/testnet';
  const onChainAdapter = info?.adapterConfig.rwa ?? null;
  const adapterDiff =
    plan && onChainAdapter
      ? ADAPTER_FIELDS.filter((k) => String(plan.plan.adapter[k]) !== String(onChainAdapter[k]))
      : [];
  const allDone = STEPS.every((s) => progress.steps[s.id]?.status === 'done');

  return (
    <section>
      <div className="panel">
        <h2>{L('4 · Deploy on testnet', '4 · Testnet\'e kur')}</h2>
        <p className="muted">
          {tr ? (<>Senin parametrelerinle, AegisFi adaptörü üzerinden fiyatlanan bir Blend v2 havuzunu Stellar <b>testnet</b>’te kurar. Cüzdanın havuz admini olur ve her havuz işlemini imzalar. Testnet RWA’sı <b>{info?.stack.rwa.code ?? 'AEGRWA'}</b> (AUTH_REQUIRED + clawback) analiz ettiğin tokenin yerini tutar.</>) : (<>Builds a Blend v2 pool on Stellar <b>testnet</b> with your parameters, priced through the AegisFi adapter. Your wallet becomes the pool admin and signs every pool transaction. The testnet RWA <b>{info?.stack.rwa.code ?? 'AEGRWA'}</b> (AUTH_REQUIRED + clawback) stands in for the
          token you analyzed.</>)}
        </p>
        {readOnly && (
          <p className="warning-box">
            {L("Read-only here: deploying needs the project's own testnet stack and keys, which this server does not hold. The plan below is exactly what a local run would put on chain. Run the app locally and follow the README to deploy.", 'Burada salt okunur: deploy için projenin kendi testnet yığını ve anahtarları gerekir, bu sunucuda yok. Aşağıdaki plan, yerel bir çalıştırmanın zincire koyacağının aynısıdır. Kurmak için uygulamayı yerelde çalıştır ve README\'yi izle.')}
          </p>
        )}
        {error && <ErrorState error={error} />}
        {!plan && !error && <Skeleton label={L('Preparing the pool plan', 'Havuz planı hazırlanıyor')} lines={3} />}
        {plan && (
          <table className="table">
            <thead>
              <tr>
                <th>{L('On chain', 'Zincirde')}</th>
                <th>{L('Value', 'Değer')}</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>{L('Pool oracle', 'Havuz oracle\'ı')}</td>
                <td className="mono">
                  {L('AegisFi adapter', 'AegisFi adaptörü')}{' '}
                  {(info?.stack.adapter ?? deployedAdapter) ? (
                    <CopyValue value={(info?.stack.adapter ?? deployedAdapter)!} href={`${ex}/contract/${(info?.stack.adapter ?? deployedAdapter)!}`} label={short((info?.stack.adapter ?? deployedAdapter)!)} />
                  ) : (
                    '–'
                  )}
                </td>
              </tr>
              <tr>
                <td>{info?.stack.rwa.code ?? 'RWA'} {L('reserve', 'rezervi')}</td>
                <td>
                  <Gl k="c_factor" /> {num(plan.plan.rwaReserve.c_factor / 1e7, 2)} · <Gl k="l_factor" /> 0 · <Gl k="supply_cap" /> {num(Number(BigInt(plan.plan.rwaReserve.supply_cap)) / 1e7)} {L('tokens', 'token')}
                </td>
              </tr>
              <tr>
                <td>{L('USDC reserve', 'USDC rezervi')}</td>
                <td>
                  <Gl k="util" /> {num(plan.plan.usdcReserve.util / 1e7, 2)} · <Gl k="max_util" /> {num(plan.plan.usdcReserve.max_util / 1e7, 2)}
                </td>
              </tr>
              <tr>
                <td><Gl k="min_collateral" /></td>
                <td>{usd(Number(BigInt(plan.plan.minCollateral)) / 1e14)}</td>
              </tr>
              <tr>
                <td><Gl k="B_max" /></td>
                <td>
                  {L(`${usd(plan.derived.maxBorrowUsd)} (${pct(plan.derived.maxBorrowShareOfPool)} of a ${usd(request.targetPoolSizeUsd)} pool) at cap price ${price(plan.derived.capPriceUsd)}`, `${usd(plan.derived.maxBorrowUsd)} (${usd(request.targetPoolSizeUsd)} havuzun ${pct(plan.derived.maxBorrowShareOfPool)}'i), tavan fiyat ${price(plan.derived.capPriceUsd)}`)}
                </td>
              </tr>
            </tbody>
          </table>
        )}
        {adapterDiff.length > 0 && (
          <p className="warning-box">
            {tr ? (<>Zincirdeki adaptör, adaptör ayarlarından şu alanlarda farklı: {adapterDiff.join(', ')}. Adaptörün 2/3 multisig’i değişikliği <span className="mono">queue_asset_config</span> ile kuyruğa alıp 7 günlük zaman kilidinden sonra uygulayana kadar havuz zincirdeki ayarlarla fiyatlanır (tavan {onChainAdapter!.cap_bps} bps, bant {onChainAdapter!.hard_band_bps} bps, alt bant {onChainAdapter!.low_band_bps} bps, pencere {onChainAdapter!.window_secs} sn, en yüksek yaş {onChainAdapter!.max_age_secs} sn).</>) : (<>The adapter on chain differs from your adapter settings in {adapterDiff.join(', ')}. The pool will be priced with the on-chain settings (cap {onChainAdapter!.cap_bps} bps, band {onChainAdapter!.hard_band_bps} bps, low band {onChainAdapter!.low_band_bps} bps, window{' '}
            {onChainAdapter!.window_secs} s, max age {onChainAdapter!.max_age_secs} s) until the adapter&apos;s 2-of-3 multisig queues the change with <span className="mono">queue_asset_config</span> and applies it after the 7-day timelock.</>)}
          </p>
        )}
        <p className="warning-box">{tr ? (<>Kurulumdan sonra havuz admini tek cüzdan anahtarındır. Demodan fazlası için onu bir <Gl k="multisig">multisig</Gl>’e devret (propose_admin / accept_admin): 7 günlük <Gl k="timelock">zaman kilidinden</Gl> sonra admin <Gl k="c_factor" /> ve <Gl k="supply_cap" />’i, onlarla birlikte <Gl k="B_max" />’i yükseltebilir.</>) : (<>After setup the pool admin is your single wallet key. For anything beyond a demo, hand it to a <Gl k="multisig">multisig</Gl> (propose_admin / accept_admin): after the 7-day <Gl k="timelock">timelock</Gl> the admin can raise <Gl k="c_factor" /> and <Gl k="supply_cap" />, and with them <Gl k="B_max" />.</>)}</p>
      </div>

      <InspectDeployment steps={STEPS} prominent={noFreighter && !wallet} />

      {!readOnly && plan && <SigningPanel done={new Set(Object.entries(progress.steps).filter(([, s]) => s?.status === 'done').map(([id]) => id))} adminKnown={wallet !== null} />}

      {!readOnly && (
      <div className="panel">
        <h3>{L('Wallet', 'Cüzdan')}</h3>
        {!wallet ? (
          <div className="row">
            <button type="button" className="primary" onClick={() => connect(connectFreighter)}>
              {L('Connect Freighter', 'Freighter\'ı bağla')}
            </button>
            {info?.devSigner && (
              <button type="button" onClick={() => connect(async () => devWallet(info.devSigner!))} title={L('Signs on the local server with a testnet key from .env (development only)', 'Yerel sunucuda .env\'deki bir testnet anahtarıyla imzalar (yalnızca geliştirme)')}>
                {L('Use the local test signer', 'Yerel test imzalayıcıyı kullan')}
              </button>
            )}
          </div>
        ) : (
          <div className="row wallet">
            <span className="badge good">{wallet.label}</span>
            <a className="mono" href={`${ex}/account/${wallet.address}`} target="_blank" rel="noreferrer">
              {short(wallet.address)}
            </a>
            <span className="muted">{account === null ? L('checking the account…', 'hesap kontrol ediliyor…') : account.exists ? `${num(Number(account.xlm ?? 0), 2)} XLM` : L('not funded yet', 'henüz doldurulmadı')}</span>
            <button type="button" className="link" onClick={() => { setWallet(null); onWalletProblem?.(null); }}>
              {L('Disconnect', 'Bağlantıyı kes')}
            </button>
          </div>
        )}
      </div>
      )}

      {!readOnly && wallet && plan && (
        <div className="panel">
          <h3>{L('Setup', 'Kurulum')}</h3>
          {signing && (
            <p className="muted small" role="status">
              {L('Checked, now in your wallet to sign:', 'Kontrol edildi, imzalamak için cüzdanında:')} <span className="mono">{signing}</span>
            </p>
          )}
          <ol className="steps">
            {STEPS.map((s) => {
              const st = progress.steps[s.id];
              const status = st?.status ?? 'pending';
              return (
                <li key={s.id} className={`step-item ${status}`}>
                  <span className="step-icon" aria-hidden="true">
                    {status === 'done' ? '✓' : status === 'error' ? '!' : status === 'running' ? '…' : ''}
                  </span>
                  <div>
                    <div>
                      {stepTitle(s)} <span className="muted small">· {tr ? BY_LABEL_TR[s.by] : BY_LABEL[s.by]}</span>
                    </div>
                    {st?.detail && <div className={`small ${status === 'error' ? 'error' : 'muted'}`}>{st.detail}</div>}
                    {st?.hash && (
                      <a className="small mono" href={`${ex}/tx/${st.hash}`} target="_blank" rel="noreferrer">
                        tx {st.hash.slice(0, 10)}…
                      </a>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
          {!allDone && (
            <>
              <label className="check">
                <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />{L('I approve creating this pool on Stellar testnet with my wallet as its admin. Each wallet step asks for my signature.', 'Bu havuzun Stellar testnet\'te, cüzdanım admini olacak şekilde kurulmasını onaylıyorum. Her cüzdan adımı imzamı ister.')}
              </label>
              <div className="row actions">
                <button type="button" className="primary" disabled={!confirmed || running} onClick={start}>
                  {running ? L('Setting up…', 'Kuruluyor…') : Object.keys(progress.steps).length > 0 ? L('Continue setup', 'Kuruluma devam et') : L('Start setup', 'Kurulumu başlat')}
                </button>
                {!progress.pool && !running && (
                  <button type="button" onClick={recoverPool} disabled={recovering} title={L('If a deploy went through but this page lost its answer', 'Deploy geçtiyse ama bu sayfa yanıtı kaybettiyse')}>
                    {recovering ? L('Searching…', 'Aranıyor…') : L('Find my pool', 'Havuzumu bul')}
                  </button>
                )}
                {Object.keys(progress.steps).length > 0 && !running && (
                  <button type="button" className="link" onClick={reset}>
                    {L('Clear the saved progress', 'Kayıtlı ilerlemeyi sil')}
                  </button>
                )}
              </div>
            </>
          )}
          {recoverNote && (
            <p className="muted small" role="status">
              {recoverNote}
            </p>
          )}
          {progress.pool && (
            <p>
              {L('Pool', 'Havuz')}{' '}
              <a className="mono" href={`${ex}/contract/${progress.pool}`} target="_blank" rel="noreferrer">
                {progress.pool}
              </a>
            </p>
          )}
        </div>
      )}

      {final && (
        <div className="panel">
          <h3>{L('Checked on chain', 'Zincirde kontrol edildi')}</h3>
          <ul className="facts">
            <Check ok={final.oracleIsAdapter}>{L('Oracle is the AegisFi adapter', 'Oracle AegisFi adaptörü')}</Check>
            <Check ok={final.status === 0}>{L(`Pool is active (status ${final.status})`, `Havuz etkin (durum ${final.status})`)}</Check>
            {final.reserves.map((r) => (
              <Check key={r.asset} ok={r.matchesPlan}>
                {r.label} {L('reserve matches your parameters', 'rezervi parametrelerinle uyuşuyor')} (<Gl k="c_factor" /> {num(r.c_factor / 1e7, 2)}, <Gl k="max_util" /> {num(r.max_util / 1e7, 2)}, supply_cap {num(Number(BigInt(r.supply_cap)) / 1e7)})
              </Check>
            ))}
            <Check ok={final.backstop.thresholdMet}>
              {L('Backstop holds', 'Backstop tutuyor')} {num(units7(final.backstop.lp))} LP = {num(units7(final.backstop.blnd))} BLND + {num(units7(final.backstop.usdc))} USDC ({final.backstop.thresholdMet ? L('threshold met', 'eşik aşıldı') : L('below the activation threshold', 'etkinleşme eşiğinin altında')})
            </Check>
            <Check ok={final.rwaAuthorized}>{L('The pool is authorized to hold the RWA', 'Havuz RWA tutmaya yetkili')}</Check>
          </ul>
        </div>
      )}

      {allDone && progress.pool && (
        <ProofReceipt
          explorer={ex}
          pool={progress.pool}
          adapter={info?.stack.adapter ?? null}
          wallet={wallet?.address ?? null}
          steps={STEPS.map((s) => ({ title: stepTitle(s), by: tr ? BY_LABEL_TR[s.by] : BY_LABEL[s.by], hash: progress.steps[s.id]?.hash ?? null }))}
          checks={final ? { ok: [final.oracleIsAdapter, final.status === 0, ...final.reserves.map((r) => r.matchesPlan), final.backstop.thresholdMet, final.rwaAuthorized].filter(Boolean).length, total: 4 + final.reserves.length } : null}
          {...(onScanPool ? { onScan: () => onScanPool(progress.pool!) } : {})}
        />
      )}
    </section>
  );
}

interface ReceiptStep {
  title: string;
  by: string;
  hash: string | null;
}

/** The setup's receipt: every address and transaction that makes the pool, each one open in the explorer. */
function ProofReceipt({ explorer, pool, adapter, wallet, steps, checks, onScan }: { explorer: string; pool: string; adapter: string | null; wallet: string | null; steps: ReceiptStep[]; checks: { ok: number; total: number } | null; onScan?: () => void }) {
  const L = useL();
  const [copied, setCopied] = useState(false);
  const text = [
    'AegisFi guarded pool (Stellar testnet)',
    `Pool: ${explorer}/contract/${pool}`,
    adapter ? `Adapter (pool oracle): ${explorer}/contract/${adapter}` : null,
    wallet ? `Admin wallet: ${explorer}/account/${wallet}` : null,
    ...steps.filter((s) => s.hash).map((s, i) => `${i + 1}. ${s.title}: ${explorer}/tx/${s.hash}`),
  ]
    .filter((l): l is string => l !== null)
    .join('\n');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2_000);
    } catch {
      /* clipboard blocked: the links above still work */
    }
  };
  return (
    <section className="panel receipt" aria-labelledby="receipt-title">
      <div className="card-head">
        <h3 id="receipt-title">{L('Proof receipt', 'Kanıt makbuzu')}</h3>
        {checks && (
          <span className={`badge ${checks.ok === checks.total ? 'good' : 'warn'}`}>
            {L(`${checks.ok}/${checks.total} on-chain checks passed`, `${checks.ok}/${checks.total} zincir kontrolü geçti`)}
          </span>
        )}
      </div>
      <p className="muted small">{L('Everything this setup put on Stellar testnet. Each line opens in the explorer, so anyone can check it without trusting this page.', 'Bu kurulumun Stellar testnet\'e koyduğu her şey. Her satır explorer\'da açılır; bu sayfaya güvenmeden herkes doğrulayabilir.')}</p>
      <ul className="receipt-list">
        <li>
          <span>{L('Pool', 'Havuz')}</span>
          <CopyValue value={pool} href={`${explorer}/contract/${pool}`} label={short(pool)} />
        </li>
        {adapter && (
          <li>
            <span>{L('Oracle: AegisFi adapter', 'Oracle: AegisFi adaptörü')}</span>
            <CopyValue value={adapter} href={`${explorer}/contract/${adapter}`} label={short(adapter)} />
          </li>
        )}
        {steps.filter((s) => s.hash).map((s) => (
          <li key={s.hash}>
            <span>{s.title}</span>
            <a className="mono" href={`${explorer}/tx/${s.hash}`} target="_blank" rel="noreferrer">tx {s.hash!.slice(0, 10)}…</a>
          </li>
        ))}
      </ul>
      <div className="row actions">
        <button type="button" onClick={copy}>{copied ? L('Copied', 'Kopyalandı') : L('Copy as text', 'Metin olarak kopyala')}</button>
        {onScan && (
          <button type="button" className="primary" onClick={onScan}>
            {L('Scan this pool →', 'Bu havuzu tara →')}
          </button>
        )}
      </div>
    </section>
  );
}

function Check({ ok, children }: { ok: boolean; children: React.ReactNode }) {
  return (
    <li>
      <span className={`flag ${ok ? 'on-good' : 'off-bad'}`}>{ok ? '✓' : '✗'}</span> {children}
    </li>
  );
}

/** Before anything is signed: how many signatures, for what, and what each side does. */
function SigningPanel({ done, adminKnown }: { done: ReadonlySet<string>; adminKnown: boolean }) {
  const { lang } = useI18n();
  const tr = lang === 'tr';
  const s = signingSummary(STEPS, done, lang);
  return (
    <section className="panel signing" aria-labelledby="signing-title">
      <h3 id="signing-title">{tr ? 'Neyi imzalayacaksın' : 'What you will sign'}</h3>
      <p>{s.headline}</p>
      <ol className="small">
        {s.wallet.map((t) => (
          <li key={t}>{t}</li>
        ))}
      </ol>
      <ul className="facts small">
        <li><span>{tr ? <>Ağ: Stellar <b>testnet</b>. XLM ve tokenlerin gerçek değeri yok; burada gerçek para harcanamaz.</> : <>Network: Stellar <b>testnet</b>. The XLM and tokens have no real value; nothing here can spend real funds.</>}</span></li>
        <li><span>{tr ? 'Her imza ayrı bir cüzdan isteğidir. Onaylamadan önce cüzdanda gösterilen ağı ve kontrat adresini kontrol et.' : 'Each signature is a separate wallet prompt. Check the network and the contract address shown in the wallet before you approve.'}</span></li>
        <li><span>{tr ? `${adminKnown ? 'Cüzdanın' : 'Bağladığın cüzdan'} havuzun admini olur; havuzu sonradan değiştirebilir (rezerv değişiklikleri 7 gün bekler).` : `${adminKnown ? 'Your wallet' : 'The wallet you connect'} becomes the pool's admin, so it can change the pool later (reserve changes wait 7 days).`}</span></li>
        {s.service.length > 0 && <li><span>{tr ? `${s.service.length} adım AegisFi testnet servisinde kendi anahtarlarıyla çalışır, senden imza istemez: ${s.service.join('; ')}.` : `${s.service.length} step${s.service.length === 1 ? '' : 's'} run on the AegisFi testnet service with its own keys, no signature from you: ${s.service.join('; ').toLowerCase()}.`}</span></li>}
        {s.friendbot.length > 0 && <li><span>{tr ? 'Hesap yeniyse Friendbot ona testnet XLM ekler.' : 'Friendbot adds testnet XLM to your account when it is new.'}</span></li>}
      </ul>
    </section>
  );
}
