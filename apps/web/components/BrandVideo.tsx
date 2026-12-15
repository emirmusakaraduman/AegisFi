'use client';
import { useEffect, useRef } from 'react';

const REPLAY_EVENT = 'aegis-logo-replay';

// The source video is 16:9 with the mark in the middle; this box is cropped out of the 1280x720 frame.
const CROP = { x: 230, y: 230, w: 780, h: 300 };
const OUT = { w: 390, h: 150 };

/**
 * The animated AegisFi logo: "Aegis" is written, then settles into the "A Fi" monogram and stays there.
 * The video has a black background, so each frame is drawn to a canvas with brightness turned into
 * transparency (black becomes clear), which works on any page background. Plays once; the last frame stays.
 * With reduced motion it jumps straight to that last frame.
 */
export function BrandVideo({ className = '' }: { className?: string }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const v = videoRef.current;
    const c = canvasRef.current;
    const ctx = c?.getContext('2d', { willReadFrequently: true });
    if (!v || !c || !ctx) return;
    let raf = 0;
    let stopped = false;

    const draw = () => {
      ctx.drawImage(v, CROP.x, CROP.y, CROP.w, CROP.h, 0, 0, OUT.w, OUT.h);
      const img = ctx.getImageData(0, 0, OUT.w, OUT.h);
      const d = img.data;
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i] ?? 0;
        const g = d[i + 1] ?? 0;
        const bl = d[i + 2] ?? 0;
        const a = Math.max(r, g, bl);
        if (a < 10) {
          d[i + 3] = 0;
        } else {
          d[i] = Math.min(255, (r * 255) / a);
          d[i + 1] = Math.min(255, (g * 255) / a);
          d[i + 2] = Math.min(255, (bl * 255) / a);
          d[i + 3] = a;
        }
      }
      ctx.putImageData(img, 0, 0);
    };
    const loop = () => {
      if (stopped) return;
      draw();
      if (!v.ended) raf = requestAnimationFrame(loop);
    };

    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const onMeta = () => {
      if (reduced) {
        v.pause();
        v.currentTime = Math.max(0, v.duration - 0.1);
      }
    };
    const onSeeked = () => draw();
    const onPlay = () => {
      if (!reduced) loop();
    };
    v.addEventListener('loadedmetadata', onMeta);
    v.addEventListener('seeked', onSeeked);
    v.addEventListener('play', onPlay);
    v.addEventListener('ended', draw);
    const onReplay = () => {
      stopped = false;
      cancelAnimationFrame(raf);
      v.currentTime = 0;
      void v.play().catch(() => undefined);
    };
    window.addEventListener(REPLAY_EVENT, onReplay);
    if (v.readyState >= 1) onMeta();
    if (!v.paused && !reduced) loop();
    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      window.removeEventListener(REPLAY_EVENT, onReplay);
      v.removeEventListener('loadedmetadata', onMeta);
      v.removeEventListener('seeked', onSeeked);
      v.removeEventListener('play', onPlay);
      v.removeEventListener('ended', draw);
    };
  }, []);

  return (
    <span className={`brand-clip ${className}`.trim()} role="img" aria-label="AegisFi">
      <canvas ref={canvasRef} width={OUT.w} height={OUT.h} />
      <video ref={videoRef} className="brand-video" src="/logo-wordmark.mp4" autoPlay muted playsInline preload="auto" />
    </span>
  );
}

/** A small "play again" button that sits beside the logo; it restarts every logo animation on the page. */
export function BrandReplay({ label }: { label: string }) {
  return (
    <button type="button" className="brand-replay" aria-label={label} title={label} onClick={() => window.dispatchEvent(new Event(REPLAY_EVENT))}>
      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M13.5 8a5.5 5.5 0 1 1-1.9-4.15" />
        <path d="M13.6 2.2v3.1h-3.1" />
      </svg>
    </button>
  );
}
