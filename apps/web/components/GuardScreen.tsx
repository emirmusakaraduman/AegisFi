'use client';
import { useEffect, useState } from 'react';
import type { GuardStep, GuardView } from '../lib/server/guard.ts';
import type { Prepared } from '../lib/server/setup.ts';
import { queuePhase, type GuardPhase } from '../lib/guard-phase.ts';
import { errorText, get, post } from './api.ts';
import { short } from './format.ts';
import { TESTNET_PASSPHRASE, connectFreighter, type Wallet } from './wallet.ts';
import { ErrorState, Skeleton, useAnnounce } from './states.tsx';
import { useL, useT } from '../lib/i18n.tsx';
import { expectedGuardTx } from '../lib/tx-expect.ts';
import { signVerified } from './sign-verified.ts';
import { A } from './A.tsx';

const fmtDate = (sec: number) => new Date(sec * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
function fmtLeft(secs: number): string {
  const d = Math.floor(secs / 86_400);
  const h = Math.floor((secs % 86_400) / 3_600);
  const m = Math.floor((secs % 3_600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** The pool guard's admin handover: read from chain, with the steps a wallet can sign. */
export function GuardScreen() {
  const L = useL();
  const { txCheck } = useT();
  const announce = useAnnounce();
  const [view, setView] = useState<GuardView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [busy, setBusy] = useState<GuardStep | null>(null);
  const [note, setNote] = useState<{ kind: 'ok' | 'bad'; text: string; hash?: string } | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));

  const load = () => get<GuardView>('/api/guard').then(setView).catch((e) => setError(errorText(e)));
  useEffect(() => {
    void load();
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000);
    return () => clearInterval(t);
  }, []);

  // Step 1: the server builds the transaction; the page shows what it contains. Step 2: the wallet signs it.
  const [review, setReview] = useState<{ step: GuardStep; prepared: Prepared } | null>(null);

  const prepare = async (step: GuardStep) => {
    if (!wallet) return;
    setBusy(step);
    setNote(null);
    setReview(null);
    try {
      setReview({ step, prepared: await post<Prepared>('/api/guard/prepare', { step, address: wallet.address }) });
    } catch (e) {
      setNote({ kind: 'bad', text: errorText(e) });
      announce(L('The step cannot be prepared', 'Adım hazırlanamadı'));
    }
    setBusy(null);
  };

  const sign = async () => {
    if (!wallet || !review) return;
    setBusy(review.step);
    try {
      const want = view ? expectedGuardTx(review.step, view.addresses, wallet.address, TESTNET_PASSPHRASE) : null;
      const signed = await signVerified(wallet, review.prepared, want, txCheck);
      const res = await post<{ hash: string }>('/api/setup/submit', { xdr: signed });
      setNote({ kind: 'ok', text: review.prepared.summary, hash: res.hash });
      setReview(null);
      announce(L('Done', 'Tamam'));
      await load();
    } catch (e) {
      setNote({ kind: 'bad', text: errorText(e) });
      announce(L('The step failed', 'Adım başarısız'));
    }
    setBusy(null);
  };

  if (error) return <ErrorState error={error} onRetry={() => { setError(null); void load(); }} />;
  if (!view) return <Skeleton />;

  const ex = view.explorer;
  const q = view.queuedPoolAdmin;
  const phase: GuardPhase = queuePhase(q, now, view.graceSecs);
  const me = wallet?.address ?? null;
  const isAdmin = me === view.admin;
  const isGuardian = me === view.guardian;
  const link = (a: string) => (
    <a className="mono" href={`${ex}/account/${a}`} target="_blank" rel="noreferrer">
      {short(a)}
    </a>
  );
  const contractLink = (a: string) => (
    <a className="mono" href={`${ex}/contract/${a}`} target="_blank" rel="noreferrer">
      {short(a)}
    </a>
  );

  const phaseText: Record<GuardPhase, string> = {
    none: L('No pool admin move is queued. The pool stays under the guard: borrowing can be stopped and reserve limits hold.', 'Kuyrukta havuz admin devri yok. Havuz guard altında: yeni borç durdurulabilir ve rezerv limitleri geçerli.'),
    waiting: q ? L(`Queued for ${short(q.address)}. It can be applied in ${fmtLeft(q.eta - now)} (${fmtDate(q.eta)}). Until then the admin or the guardian can cancel it.`, `${short(q.address)} için kuyrukta. ${fmtLeft(q.eta - now)} sonra (${fmtDate(q.eta)}) uygulanabilir. O zamana kadar admin ya da guardian iptal edebilir.`) : '',
    ready: q ? L(`Ready: anyone can apply it until ${fmtDate(q.eta + view.graceSecs)}. After that it expires and has to be queued again.`, `Hazır: ${fmtDate(q.eta + view.graceSecs)} tarihine kadar herkes uygulayabilir. Sonra süresi dolar ve yeniden kuyruğa alınmalı.`) : '',
    expired: L('The queued move expired: nobody can apply it. The admin has to queue it again; the guardian can drop it.', 'Kuyruktaki devrin süresi doldu: kimse uygulayamaz. Admin yeniden kuyruğa almalı; guardian silebilir.'),
  };

  const renderBtn = ({ step, label, enabled, why }: { step: GuardStep; label: string; enabled: boolean; why: string }) => (
    <div className="row">
      <button type="button" className={enabled ? 'primary' : undefined} disabled={!wallet || !enabled || busy !== null} onClick={() => prepare(step)} aria-describedby={`why-${step}`}>
        {busy === step && !review ? L('Preparing…', 'Hazırlanıyor…') : label}
      </button>
      <span id={`why-${step}`} className="muted small">{why}</span>
    </div>
  );

  return (
    <div className="guard-screen">
      <A className="method-back" href="/">← AegisFi</A>
      <h1>{L('Admin handover', 'Admin devri')}</h1>
      <p className="muted">
        {L('The guarded pool\'s admin is the pool guard, and the guard\'s admin is the 2-of-3 multisig. The pool admin moves only through a queue with a 7-day delay (D16), so the guardian has time to veto it.', 'Korumalı havuzun admini pool guard, guard\'ın admini 2/3 multisig. Havuz admini yalnızca 7 gün gecikmeli bir kuyruktan taşınır (D16); guardian\'a itiraz süresi kalır.')}
      </p>

      <div className="panel">
        <h3>{L('Now, on testnet', 'Şu an, testnette')}</h3>
        <dl className="kv">
          <dt>{L('Pool', 'Havuz')}</dt><dd>{contractLink(view.addresses.pool)}</dd>
          <dt>Pool guard</dt><dd>{contractLink(view.addresses.guard)}</dd>
          <dt>{L('Guard admin', 'Guard admini')}</dt><dd>{link(view.admin)}{view.addresses.multisig === view.admin ? <span className="muted"> · 2-of-3 multisig</span> : null}</dd>
          <dt>{L('Guardian', 'Guardian')}</dt><dd>{link(view.guardian)}</dd>
          <dt>{L('Guard admin handover', 'Guard admin devri')}</dt><dd>{view.pendingAdmin ? <>{L('proposed to', 'şuna önerildi:')} {link(view.pendingAdmin)}</> : <span className="muted">{L('none proposed', 'öneri yok')}</span>}</dd>
        </dl>
        <p className={phase === 'none' ? 'muted' : 'warning-box'} role="status">{phaseText[phase]}</p>
        {q && <p className="small">{L('Queued pool admin', 'Kuyruktaki havuz admini')}: {link(q.address)} · ETA {fmtDate(q.eta)}</p>}
      </div>

      <div className="panel">
        <h3>{L('Wallet', 'Cüzdan')}</h3>
        {!wallet ? (
          <div className="row">
            <button type="button" className="primary" onClick={() => connectFreighter().then(setWallet).catch((e) => setNote({ kind: 'bad', text: errorText(e) }))}>
              {L('Connect Freighter', 'Freighter\'ı bağla')}
            </button>
          </div>
        ) : (
          <div className="row wallet">
            <span className="badge good">{wallet.label}</span>
            {link(wallet.address)}
            {isAdmin && <span className="badge">{L('guard admin', 'guard admini')}</span>}
            {isGuardian && <span className="badge">{L('guardian', 'guardian')}</span>}
            {me === view.pendingAdmin && <span className="badge">{L('proposed guard admin', 'önerilen guard admini')}</span>}
            <button type="button" className="link" onClick={() => setWallet(null)}>{L('Disconnect', 'Bağlantıyı kes')}</button>
          </div>
        )}

        <ol className="steps">
          <li className="step-item pending">
            <div>
              <div>{L('1. Queue the move', '1. Devri kuyruğa al')} <span className="muted small">· {L('the multisig signs, not this page', 'multisig imzalar, bu sayfa değil')}</span></div>
              <div className="small muted"><code>pool-guard.queue_pool_admin(new_admin)</code>, {L('signed by 2 of the 3 multisig keys (there is no script for it yet; use the Stellar CLI)', '3 multisig anahtarından 2\'i imzalar (henüz script yok; Stellar CLI kullan)')}</div>
            </div>
          </li>
          <li className="step-item pending">
            <div>
              <div>{L('2. Wait 7 days, or cancel', '2. 7 gün bekle ya da iptal et')}</div>
              {renderBtn({ step: 'cancel', label: L('Cancel the queued move', 'Kuyruktaki devri iptal et'), enabled: q !== null && (isAdmin || isGuardian), why: q === null ? L('nothing is queued', 'kuyrukta bir şey yok') : isAdmin || isGuardian ? L('you are the admin or guardian', 'admin ya da guardian\'sın') : L('only the guard admin or the guardian', 'yalnızca guard admini ya da guardian') })}
            </div>
          </li>
          <li className="step-item pending">
            <div>
              <div>{L('3. Apply: propose the new admin to the pool', '3. Uygula: yeni admini havuza öner')}</div>
              {renderBtn({ step: 'apply', label: L('Apply the queued move', 'Kuyruktaki devri uygula'), enabled: phase === 'ready', why: phase === 'ready' ? L('anyone can do this now', 'şimdi herkes yapabilir') : phase === 'waiting' ? L('the delay has not passed', 'gecikme dolmadı') : phase === 'expired' ? L('expired', 'süresi doldu') : L('nothing is queued', 'kuyrukta bir şey yok') })}
            </div>
          </li>
          <li className="step-item pending">
            <div>
              <div>{L('4. The new admin accepts on the pool', '4. Yeni admin havuzda kabul eder')}</div>
              {renderBtn({ step: 'accept-pool', label: L('Accept the pool admin role', 'Havuz admin rolünü kabul et'), enabled: wallet !== null, why: L('works only for the account the pool was proposed to; the pool refuses anyone else', 'yalnızca havuzun önerildiği hesap için çalışır; başkasını havuz reddeder') })}
            </div>
          </li>
          <li className="step-item pending">
            <div>
              <div>{L('Guard admin handover (separate)', 'Guard admin devri (ayrı)')}</div>
              {renderBtn({ step: 'accept-guard', label: L('Accept the guard admin role', 'Guard admin rolünü kabul et'), enabled: view.pendingAdmin !== null && me === view.pendingAdmin, why: view.pendingAdmin ? (me === view.pendingAdmin ? L('it was proposed to you', 'sana önerildi') : L('only the proposed account can accept', 'yalnızca önerilen hesap kabul edebilir')) : L('no handover is proposed', 'öneri yok') })}
              <div className="small muted">{L('Accepting drops what the old admin queued (pool admin move, reserve limits).', 'Kabul etmek eski adminin kuyruğa aldıklarını (havuz admin devri, rezerv limitleri) siler.')}</div>
            </div>
          </li>
        </ol>
        {review && (
          <div className="warning-box" role="region" aria-label={L('What you are about to sign', 'İmzalayacağın işlem')}>
            <strong>{L('You are about to sign', 'İmzalamak üzeresin')}</strong>
            <ul className="small">
              <li>{L('Network', 'Ağ')}: {review.prepared.preview.network === 'testnet' ? 'Testnet' : L('NOT testnet: do not sign', 'Testnet DEĞİL: imzalama')}</li>
              <li>{L('From', 'Gönderen')}: <span className="mono">{review.prepared.preview.source}</span></li>
              {review.prepared.preview.calls.map((c, i) => (
                <li key={i}>
                  <span className="mono">{c.fn}({c.args.join(', ')})</span> {L('on', 'şurada:')} {c.label ?? L('an unknown contract', 'bilinmeyen bir kontrat')} <span className="mono">{c.contract}</span>
                </li>
              ))}
              {review.prepared.preview.otherOperations > 0 && <li className="error">{L(`${review.prepared.preview.otherOperations} operation(s) that are not contract calls: do not sign`, `Kontrat çağrısı olmayan ${review.prepared.preview.otherOperations} işlem: imzalama`)}</li>}
            </ul>
            <p className="small muted">{L('Your wallet shows the same call. If they differ, reject it.', 'Cüzdanın aynı çağrıyı gösterir. Farklıysa reddet.')}</p>
            <div className="row">
              <button type="button" className="primary" disabled={busy !== null || review.prepared.preview.network !== 'testnet' || review.prepared.preview.otherOperations > 0} onClick={sign}>
                {busy ? L('Waiting for your signature…', 'İmzanı bekliyor…') : L('Sign in wallet', 'Cüzdanda imzala')}
              </button>
              <button type="button" className="link" disabled={busy !== null} onClick={() => setReview(null)}>{L('Cancel', 'Vazgeç')}</button>
            </div>
          </div>
        )}
        {note && (
          <p className={note.kind === 'ok' ? 'small' : 'error'} role={note.kind === 'ok' ? 'status' : 'alert'}>
            {note.text}{' '}
            {note.hash && <a className="mono" href={`${ex}/tx/${note.hash}`} target="_blank" rel="noreferrer">tx {note.hash.slice(0, 10)}…</a>}
          </p>
        )}
      </div>
    </div>
  );
}
