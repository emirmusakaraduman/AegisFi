import { SCENARIO_IDS } from '@aegisfi/simulator/scenario-list';

/**
 * The one place the web app takes the number of stress-test scenarios from:
 * the simulator's own list (`runAll` fails if the list and the run drift apart).
 */
export const SCENARIO_COUNT: number = SCENARIO_IDS.length;
