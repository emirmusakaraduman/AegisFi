'use client';
import { useEffect, useState } from 'react';
import type { GuardStep, GuardView } from '../lib/server/guard.ts';
import type { Prepared } from '../lib/server/setup.ts';
import { queuePhase, type GuardPhase } from '../lib/guard-phase.ts';
import { errorText, get, post } from './api.ts';
import { short } from './format.ts';
import { TESTNET_PASSPHRASE, connectFreighter, type Wallet } from './wallet.ts';
import { ErrorState, Skeleton, useAnnounce } from './states.tsx';
import { useT } from '../lib/i18n.tsx';
import { expectedGuardTx } from '../lib/tx-expect.ts';
import { signVerified } from './sign-verified.ts';

const fmtDate = (sec: number) => new Date(sec * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
function fmtLeft(secs: number): string {
  const d = Math.floor(secs / 86_400);
  const h = Math.floor((secs % 86_400) / 3_600);
  const m = Math.floor((secs % 3_600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** The pool guard's admin handover: read from chain, with the steps a wallet can sign. */
export function GuardScreen() {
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
      announce('The step cannot be prepared');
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
      announce('Done');
      await load();
    } catch (e) {
      setNote({ kind: 'bad', text: errorText(e) });
      announce('The step failed');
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
    none: 'No pool admin move is queued. The pool stays under the guard: borrowing can be stopped and reserve limits hold.',
    waiting: q ? `Queued for ${short(q.address)}. It can be applied in ${fmtLeft(q.eta - now)} (${fmtDate(q.eta)}). Until then the admin or the guardian can cancel it.` : '',
    ready: q ? `Ready: anyone can apply it until ${fmtDate(q.eta + view.graceSecs)}. After that it expires and has to be queued again.` : '',
    expired: 'The queued move expired: nobody can apply it. The admin has to queue it again; the guardian can drop it.',
  };

  const renderBtn = ({ step, label, enabled, why }: { step: GuardStep; label: string; enabled: boolean; why: string }) => (
    <div className="row">
      <button type="button" className={enabled ? 'primary' : undefined} disabled={!wallet || !enabled || busy !== null} onClick={() => prepare(step)} aria-describedby={`why-${step}`}>
        {busy === step && !review ? 'Preparing…' : label}
      </button>
      <span id={`why-${step}`} className="muted small">{why}</span>
    </div>
  );

  return (
    <div className="guard-screen">
      <a className="method-back" href="/">← AegisFi</a>
      <h1>Admin handover</h1>
      <p className="muted">
        The guarded pool's admin is the pool guard, and the guard's admin is the 2-of-3 multisig. The pool admin moves only through a queue with a 7-day delay (D16), so the guardian has time to veto it.
      </p>

      <div className="panel">
        <h3>Now, on testnet</h3>
        <dl className="kv">
          <dt>Pool</dt><dd>{contractLink(view.addresses.pool)}</dd>
          <dt>Pool guard</dt><dd>{contractLink(view.addresses.guard)}</dd>
          <dt>Guard admin</dt><dd>{link(view.admin)}{view.addresses.multisig === view.admin ? <span className="muted"> · 2-of-3 multisig</span> : null}</dd>
          <dt>Guardian</dt><dd>{link(view.guardian)}</dd>
          <dt>Guard admin handover</dt><dd>{view.pendingAdmin ? <>proposed to {link(view.pendingAdmin)}</> : <span className="muted">none proposed</span>}</dd>
        </dl>
        <p className={phase === 'none' ? 'muted' : 'warning-box'} role="status">{phaseText[phase]}</p>
        {q && <p className="small">Queued pool admin: {link(q.address)} · ETA {fmtDate(q.eta)}</p>}
      </div>

      <div className="panel">
        <h3>Wallet</h3>
        {!wallet ? (
          <div className="row">
            <button type="button" className="primary" onClick={() => connectFreighter().then(setWallet).catch((e) => setNote({ kind: 'bad', text: errorText(e) }))}>
              Connect Freighter
            </button>
          </div>
        ) : (
          <div className="row wallet">
            <span className="badge good">{wallet.label}</span>
            {link(wallet.address)}
            {isAdmin && <span className="badge">guard admin</span>}
            {isGuardian && <span className="badge">guardian</span>}
            {me === view.pendingAdmin && <span className="badge">proposed guard admin</span>}
            <button type="button" className="link" onClick={() => setWallet(null)}>Disconnect</button>
          </div>
        )}

        <ol className="steps">
          <li className="step-item pending">
            <div>
              <div>1. Queue the move <span className="muted small">· the multisig signs, not this page</span></div>
              <div className="small muted"><code>pool-guard.queue_pool_admin(new_admin)</code>, signed by 2 of the 3 multisig keys (there is no script for it yet; use the Stellar CLI)</div>
            </div>
          </li>
          <li className="step-item pending">
            <div>
              <div>2. Wait 7 days, or cancel</div>
              {renderBtn({ step: 'cancel', label: 'Cancel the queued move', enabled: q !== null && (isAdmin || isGuardian), why: q === null ? 'nothing is queued' : isAdmin || isGuardian ? 'you are the admin or guardian' : 'only the guard admin or the guardian' })}
            </div>
          </li>
          <li className="step-item pending">
            <div>
              <div>3. Apply: propose the new admin to the pool</div>
              {renderBtn({ step: 'apply', label: 'Apply the queued move', enabled: phase === 'ready', why: phase === 'ready' ? 'anyone can do this now' : phase === 'waiting' ? 'the delay has not passed' : phase === 'expired' ? 'expired' : 'nothing is queued' })}
            </div>
          </li>
          <li className="step-item pending">
            <div>
              <div>4. The new admin accepts on the pool</div>
              {renderBtn({ step: 'accept-pool', label: 'Accept the pool admin role', enabled: wallet !== null, why: 'works only for the account the pool was proposed to; the pool refuses anyone else' })}
            </div>
          </li>
          <li className="step-item pending">
            <div>
              <div>Guard admin handover (separate)</div>
              {renderBtn({ step: 'accept-guard', label: 'Accept the guard admin role', enabled: view.pendingAdmin !== null && me === view.pendingAdmin, why: view.pendingAdmin ? (me === view.pendingAdmin ? 'it was proposed to you' : 'only the proposed account can accept') : 'no handover is proposed' })}
              <div className="small muted">Accepting drops what the old admin queued (pool admin move, reserve limits).</div>
            </div>
          </li>
        </ol>
        {review && (
          <div className="warning-box" role="region" aria-label={'What you are about to sign'}>
            <strong>You are about to sign</strong>
            <ul className="small">
              <li>Network: {review.prepared.preview.network === 'testnet' ? 'Testnet' : 'NOT testnet: do not sign'}</li>
              <li>From: <span className="mono">{review.prepared.preview.source}</span></li>
              {review.prepared.preview.calls.map((c, i) => (
                <li key={i}>
                  <span className="mono">{c.fn}({c.args.join(', ')})</span> on {c.label ?? 'an unknown contract'} <span className="mono">{c.contract}</span>
                </li>
              ))}
              {review.prepared.preview.otherOperations > 0 && <li className="error">{`${review.prepared.preview.otherOperations} operation(s) that are not contract calls: do not sign`}</li>}
            </ul>
            <p className="small muted">Your wallet shows the same call. If they differ, reject it.</p>
            <div className="row">
              <button type="button" className="primary" disabled={busy !== null || review.prepared.preview.network !== 'testnet' || review.prepared.preview.otherOperations > 0} onClick={sign}>
                {busy ? 'Waiting for your signature…' : 'Sign in wallet'}
              </button>
              <button type="button" className="link" disabled={busy !== null} onClick={() => setReview(null)}>Cancel</button>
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
