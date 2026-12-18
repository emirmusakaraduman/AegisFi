# Revenue model: options and a recommendation

`docs/project/PILOT.md` §7 lists five ways AegisFi could be paid for and decides none.
This page weighs them and recommends an order. **It is a recommendation for the
owner to accept or change; nothing is decided or contracted.** No prices appear
because none can be set before a partner exists.

## 1. What has to be paid for

The contracts have no operator fee and no upgrade key, so the cost is the work
around them: keeper and monitor hosting and paging (RUNBOOK.md), an RPC, the
guardian's response time, parameter reviews for each pool, keeping the risk
engine's data fresh, audits and the bounty. Grants can fund building; they do
not pay for the next five years of operating.

## 2. Criteria

1. **Independence.** The payer must not be able to buy a better verdict. A
   risk analyst paid by the party that wants a large supply cap has the wrong
   incentive; the red lines and reports must stay reproducible from public data.
2. **Fit with the product.** The product is a bound on loss, not a fee on
   volume.
3. **Cash, not promise.** Does it pay for operations?
4. **Effort and legal weight.**

## 3. The options

| Option | Independence | Pays for operations | Notes |
| --- | --- | --- | --- |
| Grant (SCF and similar) | Full | Building only | Right first money; ends |
| Flat fee per pool review and curation | Good **if** the fee does not depend on the verdict or the size | Yes, per pool | Charge for the work, publish the card, report and simulation for every pool, including the ones that fail |
| Fee per issuer listing analysis | Weak: the issuer wants "recommended" | Yes | Only with the red lines fixed in public and the reproducible report |
| Percentage of TVL or of supply cap | Poor: rewards a larger cap, the thing the risk engine exists to limit | Yes | Do not |
| Backstop deposit | Poor: the analyst holds the first loss in the pools it grades | Yield, not a fee | Aligned with lenders, but a conflict; disclose or avoid |
| Operated guardian and monitoring for a pool | Acceptable if the rule to pause is written and not discretionary | Yes, recurring | Natural subscription; the guardian must not hesitate to stop borrowing because the customer is annoyed (GOVERNANCE.md §3.3 is the rule) |

## 4. Recommendation

1. **Now:** grant-funded open source. It pays for the audit and the bounty and
   keeps the project independent while the product is unproven.
2. **First paid work, after a pilot:** a **flat fee for a pool review and
   curation** plus an optional **monitoring and guardian subscription**, both
   fixed in advance and independent of the outcome. Every report is published,
   including a "do not use this token" one.
3. **Not:** a fee proportional to supply cap or TVL, and no AegisFi capital in
   the backstops of pools it grades. If that is ever wanted, disclose it on
   every grade and the risk card.
4. **A written conflict policy** from the first paid engagement: the fee does
   not depend on the verdict; the verdict is reproducible; the red lines are
   not negotiable; any relationship with an issuer or curator is stated on the
   report.

## 5. Questions that must be answered with a partner

- Who operates the guardian key, with what response time, and who is liable
  when it is slow (PILOT.md §9)?
- A legal entity to sign contracts and receive fees.
- Whether the monitoring subscription is run by the project or handed to the
  curator with the RUNBOOK (self-hosted is the default).

## 6. A model to fill once there are inputs

```
annual cost  = hosting + RPC + paging + domain
             + guardian and review time
             + audit refresh + bounty top-ups + legal
annual income needed from fees = annual cost − grants spent on operations
pools needed = annual income needed ÷ (review fee + subscription × 12)
```

Every term needs a quote or a partner's agreement; until then the right number
of pools is not known and none is claimed.
