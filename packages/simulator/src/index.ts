/**
 * @aegisfi/simulator — stress tests that price every scenario through a
 * line-for-line TypeScript copy of the AegisFi adapter, plus the YieldBlox replay.
 */
export * from './adapter.ts';
export * from './model.ts';
export * from './scenarios.ts';
export { DEFAULT_SIM_CONFIG_PATH, SimConfigError, buildContext, loadInputs, riskConfigSha256, parseReportInputs, parseSimConfig, type LoadedInputs, type ReportInputs, type SimConfig } from './config.ts';
export { SIM_REPORT_SCHEMA, SIM_REPORT_VERSION, runAll, summary, type SimulationReport } from './report.ts';
export * from './extended.ts';
export * from './backtest.ts';
