import type { Metadata } from 'next';
import { WorkbenchApp } from '../../components/WorkbenchApp.tsx';

export const metadata: Metadata = { title: 'Workbench · AegisFi', description: 'Analyze a token, tune Blend parameters, stress-test them, deploy a guarded pool on testnet or scan existing pools.' };

export default function WorkbenchPage() {
  return (
    <main className="wb-page" id="main" tabIndex={-1}>
      <WorkbenchApp />
    </main>
  );
}
