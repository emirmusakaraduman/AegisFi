# AegisFi design decisions

Each decision records what the AegisFi oracle adapter (`contracts/aegis-adapter`)
and its tooling do, why, and what it costs. The code is the reference; every
file names the function or test that shows the behaviour. Longer notes with
Blend v2 source references are in `docs/INTERFACES.md`; roles and procedures
are in `GOVERNANCE.md`.

| Decision | Date | Subject |
| --- | --- | --- |
| D1 | 2026-12-04 | Upper band only (superseded in part by D15) |
| D2 | 2026-12-04 | Fixed price for the debt asset (USDC) |
| D3 | 2026-12-04 | No config, no price |
| D6 | 2026-12-04 | Two-step admin handover, multisig admin |
| D10 | 2026-12-05 | Time-locked governance and the guardian |
| D11 | 2026-12-05 | Confirmation window above the band |
| D12 | 2026-12-05 | The downward bound is measured, not enforced |
| D13 | 2026-12-05 | A separate ref updater |
| D14 | 2026-12-06 | Asymmetric price rule: drops pass at once |
| D15 | 2026-12-06 | Never silent: last good price above the band, pause through the pool |
| D16 | 2026-12-06 | Panel review: the ref key, stored prices and the pool admin |
| D17 | 2026-12-07 | A NAV feed confirms a fall before it passes |
| D18 | 2026-12-07 | The pool guard limits reserve changes |
| D19 | 2026-12-07 | A bounded standby when the source has no usable price |
