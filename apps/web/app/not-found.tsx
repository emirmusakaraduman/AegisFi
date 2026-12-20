'use client';

export default function NotFound() {
  return (
    <main id="main" tabIndex={-1} className="method">
      <div className="empty-state">
        <h1 className="boundary-title">Page not found</h1>
        <p className="muted">This address does not exist. The workbench is where the work happens.</p>
        <div className="row">
          <a href="/workbench">Open the workbench</a>
          <a href="/">Home</a>
        </div>
      </div>
    </main>
  );
}
