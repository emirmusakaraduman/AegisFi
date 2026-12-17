'use client';
import { useEffect, useState } from 'react';
import { useL } from '../lib/i18n.tsx';
import type { DeploymentView } from '../lib/server/deployment.ts';
import { errorText, get } from './api.ts';
import { CopyValue } from './CopyValue.tsx';
import { Skeleton } from './states.tsx';

const stamp = (t: number) => `${new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/**
 * "Inspect the last testnet deployment": for a visitor with no wallet (or one on the wrong network).
 * Addresses come from artifacts/deployment.json, the adapter's price is read live. Nothing is signed.
 */
export function InspectDeployment({ steps, prominent }: { steps: readonly { id: string; title: string }[]; prominent: boolean }) {
  const L = useL();
  const [view, setView] = useState<DeploymentView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(prominent);
  useEffect(() => {
    if (prominent) setOpen(true);
  }, [prominent]);
  useEffect(() => {
    if (!open || view) return;
    get<DeploymentView>('/api/deployment').then(setView).catch((e) => setError(errorText(e)));
  }, [open, view]);

  return (
    <div className={`panel${prominent ? ' inspect-prominent' : ''}`} role="region" aria-label={L('Inspect the last testnet deployment', 'Son testnet kurulumunu incele')}>
      <div className="card-head">
        <h3>{L('Inspect the last testnet deployment', 'Son testnet kurulumunu incele')}</h3>
        {!prominent && (
          <button type="button" className="link" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? L('Hide', 'Gizle') : L('No wallet? Look at what is already deployed', 'Cüzdanın yok mu? Kurulu olana bak')}
          </button>
        )}
      </div>
      {prominent && <p className="muted">{L('No Freighter on testnet here, so you cannot sign a deploy. You can still read what the last deployment put on chain.', 'Burada testnet\'te Freighter yok, bu yüzden kurulum imzalayamazsın. Son kurulumun zincire koyduklarını yine de okuyabilirsin.')}</p>}
      {open && (
        <>
          {error && <p className="warning-box">{error}</p>}
          {!view && !error && <Skeleton label={L('Reading the deployment', 'Kurulum okunuyor')} lines={4} />}
          {view && (
            <>
              <table className="table">
                <thead>
                  <tr>
                    <th>{L('What', 'Ne')}</th>
                    <th>{L('Address (stellar.expert)', 'Adres (stellar.expert)')}</th>
                  </tr>
                </thead>
                <tbody>
                  {view.items.map((i) => (
                    <tr key={i.key}>
                      <td>
                        <b>{L(i.name, i.nameTr)}</b>
                        <div className="muted small">{i.role}</div>
                      </td>
                      <td>
                        <CopyValue value={i.id} href={i.url} />
                        {i.createTx && (
                          <div className="muted small">
                            {L('Created in tx', 'Oluşturan işlem')}{' '}
                            <a href={i.createTx.url} target="_blank" rel="noopener noreferrer" className="mono" title={i.createTx.hash}>
                              {i.createTx.hash.slice(0, 8)}…{i.createTx.hash.slice(-6)}
                            </a>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <h4>{L('Live adapter answer', 'Adaptörün canlı cevabı')}</h4>
              {view.adapter === null ? (
                <p className="muted">{L('The adapter could not be read just now.', 'Adaptör şu an okunamadı.')}</p>
              ) : (
                <ul>
                  {view.adapter.assets.map((a) => (
                    <li key={a.label}>
                      <b>{a.label}</b> ({a.mode}):{' '}
                      {a.priceUsd === null
                        ? L(`no price. The testnet mock feed is paused; the newest source price ${a.sourceWrittenAt ? `was written ${stamp(a.sourceWrittenAt)}` : 'is unknown'}.`, `fiyat yok. Testnet mock beslemesi durmuş; kaynaktaki son fiyat ${a.sourceWrittenAt ? `${stamp(a.sourceWrittenAt)} tarihinde yazılmış` : 'bilinmiyor'}.`)
                        : L(`$${a.priceUsd.toFixed(4)}${a.ageSecs !== null ? `, written ${stamp(view.adapter!.readAt - a.ageSecs)}` : ''}${a.ceilingUsd ? `, ceiling $${a.ceilingUsd.toFixed(4)}` : ''}`, `$${a.priceUsd.toFixed(4)}${a.ageSecs !== null ? `, yazılma ${stamp(view.adapter!.readAt - a.ageSecs)}` : ''}${a.ceilingUsd ? `, tavan $${a.ceilingUsd.toFixed(4)}` : ''}`)}
                    </li>
                  ))}
                </ul>
              )}
              <p className="muted small">
                {L(`Read ${stamp(view.readAt)}. `, `Okunma: ${stamp(view.readAt)}. `)}
                {view.design}
              </p>
              <h4>{L('Setup steps', 'Kurulum adımları')}</h4>
              <ol>
                {steps.map((s) => (
                  <li key={s.id}>{s.title}</li>
                ))}
              </ol>
            </>
          )}
        </>
      )}
    </div>
  );
}
