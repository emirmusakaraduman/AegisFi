/**
 * The scenarios `runAll` produces, in report order. Pure data with no Node
 * imports, so the web page can show the count without bundling the simulator
 * (`@aegisfi/simulator/scenario-list`). `runAll` checks it matches.
 */
export const SCENARIO_IDS = [
  'price-drop',
  'stale-oracle',
  'pump',
  'liquidity-cut',
  'issuer-freeze',
  'yieldblox',
  'breaker-attack',
  'hold-above-band',
  'downward-push',
  'nav-move',
  'nav-drift',
  'crash',
  'interest-accrual',
  'auction',
  'cascade',
  'backstop-stress',
  'hold-in-band',
  'dip-then-pin',
  'ref-cut-rwa',
  'ref-cut-usdc',
  'push-down-nav',
  'nav-feed-fail',
  'source-outage',
] as const;

export type ScenarioId = (typeof SCENARIO_IDS)[number];

/**
 * The extended suite (`runExtended`), in report order. Kept apart from
 * SCENARIO_IDS so the main report (and what the web page reads from it) does
 * not change when a scenario is added here.
 */
export const EXTENDED_SCENARIO_IDS = [
  'multi-asset-pool',
  'gradual-manipulation',
  'liquidity-crunch',
  'nav-disagreement',
  'outage-expiry',
  'yieldblox-variants',
  'flash-push',
  'usdc-depeg',
  'sensitivity',
] as const;

export type ExtendedScenarioId = (typeof EXTENDED_SCENARIO_IDS)[number];
