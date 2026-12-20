'use client';

/** First tab stop on every page: jumps past the top bar to the main content. */
export function SkipLink() {
  return (
    <a className="skip-link" href="#main">
      Skip to content
    </a>
  );
}
