import { landingData } from '../lib/landing-data.ts';
import Home from './HomeClient.tsx';

// Server component: the landing page numbers are read from the committed example reports here,
// so the (large) simulation report never reaches the browser.
export default function Page() {
  return <Home landing={landingData()} />;
}
