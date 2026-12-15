import type { AnalyzerThresholds } from './config.ts';
import type {
  Finding,
  IssuerSection,
  LiquidationAssessment,
  MarketsSection,
  PlannedSetup,
  PriceSourceSection,
  RedLine,
  SupplySection,
  TokenSection,
  Verdict,
} from './risk-card.ts';
import type { Sep1Section } from './sep1.ts';

/** Blend v2 rejects oracle prices older than this (pool/src/pool/pool.rs:126). */
export const BLEND_MAX_PRICE_AGE_SECS = 24 * 60 * 60;

export interface CheckFacts {
  token: TokenSection;
  issuer: IssuerSection | null;
  markets: MarketsSection;
  priceSource: PriceSourceSection;
  plannedSetup: PlannedSetup;
  /** 1.3.0 facts; absent in older callers. */
  supply?: SupplySection | null;
  sep1?: Sep1Section | null;
}

function fmtPct(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

function fmtUsd(n: number): string {
  return `$${Math.round(n).toLocaleString('en-US')}`;
}

/** The four red lines from CLAUDE.md ("Kırmızı çizgiler"). */
export function evaluateRedLines(f: CheckFacts): RedLine[] {
  const setup = f.plannedSetup;
  const custom = f.token.type === 'soroban_custom';
  const clawback = f.issuer?.flags.authClawbackEnabled ?? null;
  const authRequired = f.issuer?.flags.authRequired ?? null;

  const clawbackLine = ((): RedLine => {
    const rule = 'Clawback is enabled but the pool does not price through the AegisFi adapter';
    if (custom) {
      return {
        id: 'CLAWBACK_WITHOUT_ADAPTER',
        status: setup.usesAegisAdapter === true ? 'clear' : 'needs_input',
        rule,
        detail: 'A custom contract may implement clawback; unknown until the contract is reviewed.',
      };
    }
    if (!clawback) return { id: 'CLAWBACK_WITHOUT_ADAPTER', status: 'clear', rule, detail: 'Issuer has no AUTH_CLAWBACK_ENABLED.' };
    if (setup.usesAegisAdapter === true) {
      return { id: 'CLAWBACK_WITHOUT_ADAPTER', status: 'clear', rule, detail: 'Clawback enabled; the pool is planned to use the AegisFi adapter.' };
    }
    return {
      id: 'CLAWBACK_WITHOUT_ADAPTER',
      status: setup.usesAegisAdapter === false ? 'triggered' : 'needs_input',
      rule,
      detail:
        setup.usesAegisAdapter === false
          ? 'Issuer has AUTH_CLAWBACK_ENABLED and the planned pool does not use the AegisFi adapter.'
          : 'Issuer has AUTH_CLAWBACK_ENABLED; declare whether the pool will use the AegisFi adapter (--uses-adapter).',
    };
  })();

  const priceLine = ((): RedLine => {
    const rule = 'No trusted price source and no reference NAV';
    const hasNav = setup.referenceNavUsd !== null;
    const hasQuote = f.priceSource.quote !== null;
    // Cards from before 1.2.0 have no kind: unknown.
    const kind = f.priceSource.kind ?? 'unknown';
    if (hasNav) {
      const parts = [hasQuote ? `oracle ${f.priceSource.oracle} quotes it (${kind})` : null, `reference NAV ${setup.referenceNavUsd} USD given`].filter(Boolean);
      return { id: 'NO_PRICE_SOURCE_OR_NAV', status: 'clear', rule, detail: `${parts.join('; ')}.` };
    }
    if (hasQuote && (kind === 'aggregated' || kind === 'admin')) {
      return { id: 'NO_PRICE_SOURCE_OR_NAV', status: 'clear', rule, detail: `oracle ${f.priceSource.oracle} quotes it (${kind} source).` };
    }
    if (hasQuote && kind === 'dex') {
      // The source being guarded cannot also be the reference: a card made during
      // a manipulation would carry the manipulated price into ref_price (YieldBlox).
      return {
        id: 'NO_PRICE_SOURCE_OR_NAV',
        status: 'needs_input',
        rule,
        detail: `Oracle ${f.priceSource.oracle} prices it from Stellar DEX trades, which a thin market lets anyone move; it cannot also be the reference price. Give the issuer's NAV (--reference-nav).`,
      };
    }
    if (hasQuote) {
      return {
        id: 'NO_PRICE_SOURCE_OR_NAV',
        status: 'needs_input',
        rule,
        detail: `Oracle ${f.priceSource.oracle} quotes it, but what its price is made from is unknown: declare it (--oracle-kind dex|aggregated|admin) or give the issuer's NAV (--reference-nav).`,
      };
    }
    if (!f.priceSource.checked) {
      return {
        id: 'NO_PRICE_SOURCE_OR_NAV',
        status: 'needs_input',
        rule,
        detail: 'No oracle was checked and no NAV given; pass --oracle or --reference-nav.',
      };
    }
    return {
      id: 'NO_PRICE_SOURCE_OR_NAV',
      status: 'triggered',
      rule,
      detail: `Oracle ${f.priceSource.oracle} has no price for this token${f.priceSource.error ? ` (${f.priceSource.error})` : ''} and no reference NAV was given.`,
    };
  })();

  const authLine = ((): RedLine => {
    const rule = 'Permissioned token (AUTH_REQUIRED) but liquidator authorization is not planned';
    if (custom) {
      return {
        id: 'PERMISSIONED_WITHOUT_LIQUIDATOR_AUTH',
        status: setup.liquidatorAuthorizationPlanned === true ? 'clear' : 'needs_input',
        rule,
        detail: 'A custom contract may restrict transfers; unknown until the contract is reviewed.',
      };
    }
    if (!authRequired) {
      return { id: 'PERMISSIONED_WITHOUT_LIQUIDATOR_AUTH', status: 'clear', rule, detail: 'Issuer has no AUTH_REQUIRED.' };
    }
    if (setup.liquidatorAuthorizationPlanned === true) {
      return { id: 'PERMISSIONED_WITHOUT_LIQUIDATOR_AUTH', status: 'clear', rule, detail: 'AUTH_REQUIRED; liquidator authorization is planned.' };
    }
    return {
      id: 'PERMISSIONED_WITHOUT_LIQUIDATOR_AUTH',
      status: setup.liquidatorAuthorizationPlanned === false ? 'triggered' : 'needs_input',
      rule,
      detail:
        setup.liquidatorAuthorizationPlanned === false
          ? 'AUTH_REQUIRED: unauthorized liquidators cannot withdraw seized collateral, and no authorization is planned.'
          : 'AUTH_REQUIRED: declare whether liquidators will be authorized (--liquidator-auth-planned).',
    };
  })();

  const customLine: RedLine = {
    id: 'UNREVIEWED_CUSTOM_CONTRACT',
    status: custom && setup.customContractReviewed !== true ? 'triggered' : 'clear',
    rule: 'Custom (non-SAC) Soroban token contract that has not been reviewed',
    detail: custom
      ? setup.customContractReviewed === true
        ? `Custom contract (wasm ${f.token.wasmHash}) declared as reviewed.`
        : `Custom contract (wasm ${f.token.wasmHash}) has not been declared reviewed (--contract-reviewed).`
      : 'Token is a classic asset / SAC.',
  };

  return [clawbackLine, priceLine, authLine, customLine];
}

/** Can a Blend liquidation actually work, and what can go wrong? */
export function evaluateLiquidation(f: CheckFacts, t: AnalyzerThresholds): LiquidationAssessment {
  const findings: Finding[] = [];
  const s = f.markets.summary;

  if (f.token.type === 'soroban_custom' && !f.markets.amm.pools.some((p) => p.counterUsd !== null && p.counterReserve > 0)) {
    findings.push({
      code: 'MARKET_NOT_COVERED',
      severity: 'warning',
      message: 'Custom Soroban tokens do not trade on SDEX or classic AMMs, and no Soroswap pair or Aquarius constant-product pool against a priced quote was found; other Soroban AMMs (Phoenix, Aquarius stable or concentrated pools) are not measured.',
    });
  } else {
    const anyBids = f.markets.pairs.some((p) => p.orderBook.bidLevels > 0);
    const anyUsdAmm = f.markets.amm.pools.some((p) => p.counterUsd !== null && p.counterReserve > 0);
    if (!anyBids && !anyUsdAmm) {
      findings.push({
        code: 'NO_MARKET',
        severity: 'blocking',
        message: 'No SDEX bids and no classic AMM pool against a priced quote asset: a liquidator has nowhere to sell seized collateral.',
      });
    } else {
      const band = s.bidDepthUsd.find((b) => b.bandPct === t.liquidationBandPct);
      if (band && band.totalUsd < t.minLiquidationDepthUsd) {
        findings.push({
          code: 'THIN_DEPTH',
          severity: 'warning',
          message: `Only ${fmtUsd(band.totalUsd)} can be sold within ${t.liquidationBandPct}% of the price (SDEX ${fmtUsd(band.sdexUsd)} + AMM ${fmtUsd(band.ammUsd)}); threshold ${fmtUsd(t.minLiquidationDepthUsd)}.`,
        });
      }
    }
    if (s.spreadPct !== null && s.spreadPct > t.maxSpreadPct) {
      findings.push({
        code: 'WIDE_SPREAD',
        severity: 'warning',
        message: `SDEX spread is ${s.spreadPct.toFixed(2)}% (threshold ${t.maxSpreadPct}%).`,
      });
    }
    if (s.volume7dUsd < t.minVolume7dUsd) {
      findings.push({
        code: 'LOW_VOLUME',
        severity: 'warning',
        message: `7-day volume against priced quotes is ${fmtUsd(s.volume7dUsd)} (${s.tradeCount7d} trades); threshold ${fmtUsd(t.minVolume7dUsd)}.`,
      });
    }
  }

  const powers = f.issuer?.powers;
  if (powers?.requiresAuthorization) {
    findings.push({
      code: 'AUTHORIZATION_REQUIRED',
      severity: 'warning',
      message: 'AUTH_REQUIRED: the Blend pool must be authorized (SAC set_authorized) before anyone can supply, and liquidators and every buyer of seized collateral need issuer authorization.',
    });
  }
  if (powers?.canFreeze) {
    findings.push({
      code: 'ISSUER_CAN_FREEZE',
      severity: 'warning',
      message: 'AUTH_REVOCABLE: the issuer can deauthorize the pool contract or a liquidator; the token then cannot leave the pool or the liquidator.',
    });
  }
  if (powers?.canClawback) {
    findings.push({
      code: 'ISSUER_CAN_CLAWBACK',
      severity: 'warning',
      message: 'AUTH_CLAWBACK_ENABLED: the issuer can claw back collateral, including from the pool contract itself, leaving liabilities uncovered.',
    });
  }

  const ps = f.priceSource;
  if (ps.checked && ps.quote === null) {
    findings.push({
      code: 'NO_ORACLE_PRICE',
      severity: 'warning',
      message: `Oracle ${ps.oracle} returned no price. If this oracle is used directly, Blend reverts every health-checked action, liquidations included.`,
    });
  }
  if (ps.ageSecs !== null) {
    if (ps.ageSecs < -t.maxOracleFutureSecs) {
      findings.push({
        code: 'ORACLE_TIMESTAMP_IN_FUTURE',
        severity: 'warning',
        message: `The oracle's timestamp is ${Math.round(-ps.ageSecs)} s ahead of the ledger: a broken or hostile feed. Blend does not reject future prices; the AegisFi adapter returns None for them.`,
      });
    } else if (ps.ageSecs > BLEND_MAX_PRICE_AGE_SECS) {
      findings.push({
        code: 'ORACLE_TOO_OLD_FOR_BLEND',
        severity: 'blocking',
        message: `Oracle price is ${Math.round(ps.ageSecs / 3600)} h old; Blend rejects prices older than 24 h, so liquidations would revert.`,
      });
    } else if (ps.ageSecs > t.maxOracleAgeSecs) {
      findings.push({
        code: 'ORACLE_STALE',
        severity: 'warning',
        message: `Oracle price is ${Math.round(ps.ageSecs / 60)} min old (threshold ${Math.round(t.maxOracleAgeSecs / 60)} min).`,
      });
    }
  }

  const level = findings.some((x) => x.severity === 'blocking')
    ? 'blocked'
    : findings.some((x) => x.severity === 'warning')
      ? 'warning'
      : 'ok';
  return { level, findings };
}

/** Findings that are not about liquidation mechanics. */
export function evaluateWarnings(f: CheckFacts, t: AnalyzerThresholds): Finding[] {
  const out: Finding[] = [];
  const sac = f.token.sac;
  if (sac && !sac.deployed) {
    out.push({
      code: 'SAC_NOT_DEPLOYED',
      severity: 'warning',
      message: `Blend reserves are token contracts; this asset's SAC (${sac.derivedAddress}) is not deployed yet. Anyone can deploy it.`,
    });
  }
  if (sac?.matchesInput === false) {
    out.push({
      code: 'SAC_ADDRESS_MISMATCH',
      severity: 'blocking',
      message: `Contract claims to wrap ${f.token.asset} but the derived SAC address is ${sac.derivedAddress}.`,
    });
  }
  if (sac && sac.deployed && sac.admin === null) {
    // Fail closed: an unknown admin may be someone other than the issuer.
    out.push({
      code: 'SAC_ADMIN_UNKNOWN',
      severity: 'warning',
      message: 'Could not read the SAC admin. The admin (not the issuer) freezes and claws back balances held by contracts such as the pool; check it before use.',
    });
  }
  if (sac?.adminIsIssuer === false) {
    out.push({
      code: 'SAC_ADMIN_NOT_ISSUER',
      severity: 'warning',
      message: sac.adminIsContract
        ? `SAC admin is a contract (${sac.admin}): mint, set_authorized and clawback through the SAC are controlled by that contract's code. Review it like a custom contract.`
        : `SAC admin (${sac.admin}) is not the issuer account: a second key can mint, authorize and claw back.${sac.adminKeysForMedium === 1 ? ' One key of that account is enough.' : ''}`,
    });
  }
  if (f.token.sameCodeOtherIssuers !== null && f.token.sameCodeOtherIssuers > 0) {
    out.push({
      code: 'LOOKALIKE_CODES',
      severity: f.token.largestIssuerForCode === false ? 'warning' : 'info',
      message: `${f.token.sameCodeOtherIssuers} other issuer(s) use the code ${f.token.code}${f.token.largestIssuerForCode === false ? '; this issuer is NOT the one with the most holders' : '; this issuer has the most holders'}. Always identify the token by issuer / contract address.`,
    });
  }
  const ps = f.priceSource;
  if (ps.deviationFromMarketPct !== null && Math.abs(ps.deviationFromMarketPct) > t.maxOracleMarketDeviationPct) {
    out.push({
      code: 'ORACLE_MARKET_DEVIATION',
      severity: 'warning',
      message: `Oracle price differs from the SDEX mid by ${ps.deviationFromMarketPct.toFixed(2)}% (threshold ${t.maxOracleMarketDeviationPct}%).`,
    });
  }
  if (ps.quote !== null && ps.priceUsd === null) {
    out.push({ code: 'ORACLE_BASE_NOT_USD', severity: 'info', message: `Oracle base ${ps.quote.base} is not USD/USDC; USD conversion skipped.` });
  }
  if (ps.quote?.resolution === null) {
    out.push({
      code: 'ORACLE_RESOLUTION_UNKNOWN',
      severity: 'warning',
      message: 'The oracle has no readable resolution(). Downstream recommendations assume the default source resolution for max_age and the confirmation window; check the real update interval.',
    });
  }
  if (f.plannedSetup.referenceNavUsd === null) {
    out.push({
      code: 'NO_REFERENCE_NAV',
      severity: 'info',
      message: 'The AegisFi adapter needs a reference price (ref_price) per asset; none was given (--reference-nav).',
    });
  }
  const control = f.issuer?.control;
  const powers = f.issuer?.powers;
  if (control && control.keysForMedium === 1) {
    out.push({
      code: 'ISSUER_SINGLE_KEY',
      severity: 'warning',
      message: `One key can sign the issuer's medium-threshold operations: mint (payment), clawback and flag changes${powers?.canFreeze ? ', and freezing (low threshold)' : ''}. A single stolen or lost key controls the token; ask for a multisig issuer.`,
    });
  } else if (control && control.keysForLow === 1 && powers?.canFreeze) {
    out.push({
      code: 'ISSUER_SINGLE_KEY',
      severity: 'warning',
      message: `One key reaches the issuer's low threshold, which is enough to freeze any classic holder (AllowTrust / SetTrustLineFlags), e.g. a liquidator; minting and clawback need ${control.keysForMedium ?? 'no possible set of'} keys.`,
    });
  }
  if (control && control.keysForMedium === null) {
    out.push({
      code: 'ISSUER_LOCKED',
      severity: 'info',
      message:
        sac?.adminIsIssuer === false
          ? `No set of the issuer's keys reaches the medium threshold: no classic minting, clawback or flag changes. The SAC admin (${sac.admin}) is another party and can still mint, freeze and claw back through the SAC, including the pool's balance.`
          : sac?.adminIsIssuer === null
            ? "No set of the issuer's keys reaches the medium threshold: no classic minting, clawback or flag changes. The SAC admin is unknown, and it may still act through the SAC."
            : "No set of the issuer's keys reaches the medium threshold: no more minting, clawback or flag changes are possible.",
    });
  }

  const sep1 = f.sep1;
  if (sep1 && sep1.status !== 'skipped') {
    if (sep1.status === 'ok' && sep1.currency) {
      const c = sep1.currency;
      if (c.regulated === true) {
        out.push({
          code: 'SEP8_REGULATED',
          severity: 'warning',
          message: `stellar.toml marks ${c.code} as a SEP-8 regulated asset (approval server ${c.approvalServer ?? 'not given'}): transfers need the issuer's approval, so a liquidator may not be able to sell seized collateral.`,
        });
      }
      if (!c.attestationOfReserve) {
        out.push({ code: 'SEP1_NO_ATTESTATION', severity: 'info', message: `stellar.toml lists ${c.code} but gives no attestation_of_reserve; the reference NAV must be checked elsewhere.` });
      }
      if (sep1.issuerInAccounts === false) {
        out.push({ code: 'SEP1_ISSUER_NOT_IN_ACCOUNTS', severity: 'info', message: `${sep1.url} lists ${c.code} but not the issuer under ACCOUNTS.` });
      }
    } else {
      const why =
        sep1.status === 'not_listed'
          ? `${sep1.url} does not list this code and issuer under CURRENCIES (possible impersonation)`
          : sep1.status === 'no_home_domain'
            ? 'the issuer has no home domain'
            : `${sep1.url ?? sep1.homeDomain} could not be read (${sep1.error ?? sep1.status})`;
      out.push({
        code: 'SEP1_UNVERIFIED',
        severity: 'warning',
        message: `The issuer cannot be tied to an organization through SEP-1: ${why}. Who stands behind the NAV, the reserves and redemption must be established some other way.`,
      });
    }
  }

  const supply = f.supply;
  if (supply) {
    if (supply.contractShare !== null && supply.contractShare > t.contractShareInfo) {
      out.push({
        code: 'SUPPLY_IN_CONTRACTS',
        severity: 'info',
        message: `${fmtPct(supply.contractShare)} of the supply (${Math.round(supply.inContracts).toLocaleString('en-US')} units in ${supply.contractCount} contracts) sits in Soroban contracts such as lending pools and vaults; \`circulating\` covers trustline balances only.`,
      });
    }
    if (supply.concentration === null || supply.concentration === undefined) {
      out.push({
        code: 'HOLDER_CONCENTRATION_UNKNOWN',
        severity: 'warning',
        message: 'Holder concentration could not be measured: one holder might fill the supply cap alone. Check the largest holders before use.',
      });
    }
    const top = supply.concentration?.topHolders[0];
    if (top && supply.concentration!.top1Share > t.maxTopHolderShare) {
      out.push({
        code: 'HOLDER_CONCENTRATION',
        severity: 'warning',
        message: `${top.account} holds ${fmtPct(top.share)} of the supply. Unless it is the issuer's distribution account, one holder could fill the supply cap alone and dominate selling during liquidations.`,
      });
    }
  }

  if (f.markets.pairs.some((p) => p.quoteUsd === null)) {
    out.push({
      code: 'QUOTE_USD_UNKNOWN',
      severity: 'info',
      message: `No USD price for quote(s) ${f.markets.pairs.filter((p) => p.quoteUsd === null).map((p) => p.quote).join(', ')}; excluded from USD totals.`,
    });
  }
  return out;
}

export function decideVerdict(redLines: RedLine[], liquidation: LiquidationAssessment, warnings: Finding[]): Verdict {
  const triggered = redLines.filter((r) => r.status === 'triggered');
  const blocking = [...liquidation.findings, ...warnings].filter((x) => x.severity === 'blocking');
  if (triggered.length > 0 || blocking.length > 0) {
    return {
      status: 'NOT_ELIGIBLE',
      summary: 'This token cannot be used as collateral.',
      reasons: [...triggered.map((r) => `${r.id}: ${r.detail}`), ...blocking.map((x) => `${x.code}: ${x.message}`)],
    };
  }
  const pending = redLines.filter((r) => r.status === 'needs_input');
  if (pending.length > 0) {
    return {
      status: 'NEEDS_INPUT',
      summary: 'No red line is triggered yet, but some depend on planned-setup inputs that were not declared.',
      reasons: pending.map((r) => `${r.id}: ${r.detail}`),
    };
  }
  const warningCount = liquidation.findings.filter((x) => x.severity === 'warning').length;
  return {
    status: 'ELIGIBLE_WITH_CONDITIONS',
    summary: `No red line triggered. Blend parameters must come from the risk engine; ${warningCount} liquidation warning(s) apply.`,
    reasons: liquidation.findings.filter((x) => x.severity === 'warning').map((x) => `${x.code}: ${x.message}`),
  };
}
