import type { Metadata } from 'next';
import { GuardScreen } from '../../components/GuardScreen.tsx';

export const metadata: Metadata = { title: 'Admin handover · AegisFi', description: "The pool guard's admin handover on testnet: what is queued, when it can be applied, who can cancel it." };

export default function GuardPage() {
  return (
    <main className="wb-page" id="main" tabIndex={-1}>
      <GuardScreen />
    </main>
  );
}
