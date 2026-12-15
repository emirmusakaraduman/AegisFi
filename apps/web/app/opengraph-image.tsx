import { readFile } from 'node:fs/promises';
import { ImageResponse } from 'next/og';
import { SITE_NAME, SITE_TAGLINE } from '../lib/site.ts';

// The share image (Open Graph and Twitter). Drawn at build time with the font next/og ships:
// no network, no font files. Static: it does not depend on the request.
export const alt = `${SITE_NAME}: ${SITE_TAGLINE}`;
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

export default async function OpenGraphImage() {
  // The "A Fi" mark, the last frame of the animated logo (same picture as the favicon).
  const mark = `data:image/png;base64,${Buffer.from(await readFile(new URL('./icon.png', import.meta.url))).toString('base64')}`;
  return new ImageResponse(
    (
      <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'center', padding: '0 96px', background: 'linear-gradient(135deg, #0b0f14 0%, #17210f 55%, #3a2a0c 100%)', color: '#f4ecd8' }}>
        <img src={mark} width={150} height={150} alt="" style={{ marginBottom: 28, borderRadius: 24 }} />
        <div style={{ display: 'flex', fontSize: 28, letterSpacing: 6, textTransform: 'uppercase', color: '#d9a441' }}>RWA collateral for Blend on Stellar</div>
        <div style={{ display: 'flex', fontSize: 148, fontWeight: 700, marginTop: 24 }}>{SITE_NAME}</div>
        <div style={{ display: 'flex', fontSize: 48, marginTop: 24, color: '#e8dcc0' }}>{SITE_TAGLINE}</div>
        <div style={{ display: 'flex', fontSize: 26, marginTop: 56, color: '#9aa38c' }}>Testnet prototype · no real funds</div>
      </div>
    ),
    size,
  );
}
