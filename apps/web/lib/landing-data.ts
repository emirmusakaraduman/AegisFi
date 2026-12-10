// Every number on the landing page that is not already derived elsewhere comes from here,
// and from the committed example reports, never typed by hand. Server only (page.tsx):
// the simulation report is large and must not ship to the browser.
import simulation from '../../../packages/simulator/examples/simulation-report.json';
import { SCENARIO_COUNT } from './scenarios.ts';
import risk from '../../../packages/risk-engine/examples/ustry-mainnet-report.json';

interface Variant {
  id: string;
  oraclePriceUsd: number;
  extra?: { borrowUsd?: number; capPriceUsd?: number };
}
interface Scenario {
  id: string;
  variants?: Variant[];
}

export interface LandingData {
  /** Number of stress-test scenarios (the simulator's scenario list). */
  scenarioCount: number;
  /** YieldBlox replay: the manipulated source price (USD), what the adapter answers (USD), both borrows (USDC). */
  yieldblox: { sourcePriceUsd: number; adapterPriceUsd: number; borrowedWithoutUsd: number; borrowedWithUsd: number };
  /** Risk engine's USTRY proposal today: the most that can be borrowed (USD). */
  ustryMaxBorrowUsd: number;
}

const scenarios = (simulation as unknown as { scenarios: Scenario[] }).scenarios;

function variant(scenario: string, id: string): Variant {
  const v = scenarios.find((s) => s.id === scenario)?.variants?.find((x) => x.id === id);
  if (!v) throw new Error(`simulation-report.json has no ${scenario}/${id}: the landing page numbers need it`);
  return v;
}

export function landingData(): LandingData {
  const raw = variant('yieldblox', 'yieldblox-raw');
  const guarded = variant('yieldblox', 'yieldblox-aegis-typical-band');
  const borrowedWithoutUsd = raw.extra?.borrowUsd;
  const borrowedWithUsd = guarded.extra?.borrowUsd;
  const maxBorrow = (risk as unknown as { analysis?: { bounds?: { maxBorrowUsd?: number } } }).analysis?.bounds?.maxBorrowUsd;
  if (borrowedWithoutUsd === undefined || borrowedWithUsd === undefined || maxBorrow === undefined) {
    throw new Error('example reports lack the borrow figures the landing page shows');
  }
  return {
    scenarioCount: SCENARIO_COUNT,
    yieldblox: { sourcePriceUsd: raw.oraclePriceUsd, adapterPriceUsd: guarded.oraclePriceUsd, borrowedWithoutUsd, borrowedWithUsd },
    ustryMaxBorrowUsd: maxBorrow,
  };
}
