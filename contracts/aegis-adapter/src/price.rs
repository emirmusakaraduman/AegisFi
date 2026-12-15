//! Pure price logic of the adapter (no storage, no host calls). The
//! off-chain simulator mirrors these functions; the parity vectors tie them.

use super::*;

// -------------------------------------------------------------------------
// Price checks (pure; the off-chain simulator mirrors these)
// -------------------------------------------------------------------------

/// Where a price sits relative to the bands.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Band {
    Below,
    Inside,
    Above,
}

/// `ref × (BPS + bps)`, the upper price limit scaled by `BPS`, or `None` on overflow.
pub(crate) fn scaled_limit(ref_price: i128, bps: u32) -> Option<i128> {
    ref_price.checked_mul(BPS.checked_add(bps as i128)?)
}

/// `ref × (BPS − bps)`, the lower price limit scaled by `BPS`, or `None` on overflow.
pub(crate) fn scaled_floor(ref_price: i128, bps: u32) -> Option<i128> {
    ref_price.checked_mul(BPS.checked_sub(bps as i128)?)
}

/// The cap price `floor(ref × (1 + cap))`.
pub fn cap_price(config: &AssetConfig) -> Option<i128> {
    Some(scaled_limit(config.ref_price, config.cap_bps)? / BPS)
}

/// The lower band edge `floor(ref × (1 − low_band))`.
pub fn floor_price(config: &AssetConfig) -> Option<i128> {
    Some(scaled_floor(config.ref_price, config.low_band_bps)? / BPS)
}

/// The band of a price: `None` for `price <= 0` or when a band limit
/// overflows (fail closed). A price whose `× BPS` overflows is above any band.
pub fn band_of(config: &AssetConfig, price: i128) -> Option<Band> {
    if price <= 0 {
        return None;
    }
    let upper = scaled_limit(config.ref_price, config.hard_band_bps)?;
    let Some(scaled) = price.checked_mul(BPS) else {
        return Some(Band::Above);
    };
    if scaled > upper {
        return Some(Band::Above);
    }
    if scaled < scaled_floor(config.ref_price, config.low_band_bps)? {
        return Some(Band::Below);
    }
    Some(Band::Inside)
}

/// A price at or below the hard band, clamped to the cap.
pub(crate) fn clamp_to_cap(config: &AssetConfig, data: PriceData) -> Option<PriceData> {
    let scaled = data.price.checked_mul(BPS)?;
    let cap_scaled = scaled_limit(config.ref_price, config.cap_bps)?;
    if scaled > cap_scaled {
        return Some(PriceData {
            price: cap_scaled / BPS,
            timestamp: data.timestamp,
        });
    }
    Some(data)
}

/// The cap price with `data`'s timestamp (D15: a price above the hard band).
pub(crate) fn at_cap(config: &AssetConfig, data: &PriceData) -> Option<PriceData> {
    Some(PriceData {
        price: cap_price(config)?,
        timestamp: data.timestamp,
    })
}

/// The cap only, for historical reads: `None` for `price <= 0`, the cap
/// price above the cap (including above the hard band, D15), else unchanged.
/// No staleness, no window, no lower band.
pub fn bound_price(config: &AssetConfig, data: PriceData) -> Option<PriceData> {
    if data.price <= 0 {
        return None;
    }
    match data.price.checked_mul(BPS) {
        Some(_) => clamp_to_cap(config, data),
        None => at_cap(config, &data),
    }
}

/// True for a positive price at or below the hard band (inside or below the
/// bands): one `lastprice` passes without a fallback.
pub(crate) fn not_above(config: &AssetConfig, price: i128) -> bool {
    matches!(
        band_of(config, price),
        Some(Band::Inside) | Some(Band::Below)
    )
}

/// The newest record of `history` at or below the hard band and no older
/// than `window_secs` at `now`. Below-band records count (D14: a drop is a
/// good price), so a pump after a real fall falls back to the fallen price.
pub fn last_good(config: &AssetConfig, history: &Vec<PriceData>, now: u64) -> Option<PriceData> {
    let mut best: Option<PriceData> = None;
    for r in history.iter() {
        if r.timestamp > now || now - r.timestamp > config.window_secs {
            continue;
        }
        if !not_above(config, r.price) {
            continue;
        }
        if best.as_ref().is_none_or(|b| r.timestamp > b.timestamp) {
            best = Some(r);
        }
    }
    best
}

/// The stored last good price if it can still stand in (D15): not in the
/// future, younger than Blend's 24 h limit, and at or below the hard band of
/// the current config. A stored price below the lower band is limited by
/// `check_price` (D16).
pub fn usable_stored(
    config: &AssetConfig,
    stored: Option<PriceData>,
    now: u64,
) -> Option<PriceData> {
    stored.filter(|r| {
        r.timestamp <= now
            && now - r.timestamp < BLEND_MAX_PRICE_AGE_SECS
            && not_above(config, r.price)
    })
}

/// The full guarded `lastprice` check (steps 2–6) of the latest source record
/// at ledger time `now`, without the NAV check (D16 behaviour). `history` and
/// `stored` are called only when the latest price is above the hard band:
/// `history` (window on only) returns the source's recent records (`None` if
/// the source cannot give them), `stored` the adapter's stored last good
/// price. Above the hard band the result is never `None` (D15).
pub fn check_price<F, G>(
    config: &AssetConfig,
    data: PriceData,
    now: u64,
    history: F,
    stored: G,
) -> Option<PriceData>
where
    F: FnOnce() -> Option<Vec<PriceData>>,
    G: FnOnce() -> Option<PriceData>,
{
    let mut history = Lazy::new(history);
    check_bands(config, data, now, &mut history, stored)
}

/// What the NAV check (D17) did to an answer.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Checked {
    /// What `lastprice` returns.
    pub out: PriceData,
    /// Set when an unconfirmed fall was held: the answer without the NAV
    /// check, and the NAV (in the adapter's decimals) that set the line.
    pub held: Option<(PriceData, i128)>,
    /// True when the check was warranted (a fresh NAV put the answer below its
    /// line) but the source history could not confirm or refute the fall, so
    /// the fall passed as in D16 (fail open). `lastprice` publishes
    /// `nav_check_skipped` for the monitor.
    pub blind: bool,
}

/// `check_price` followed by the NAV check (D17). `nav` returns the NAV
/// record already rescaled to the adapter's decimals; it is called only when
/// the answer is below `ref × (1 − disagree)`. `history` is read at most once.
pub fn check_price_nav<F, G, N>(
    config: &AssetConfig,
    data: PriceData,
    now: u64,
    history: F,
    stored: G,
    nav: N,
) -> Option<Checked>
where
    F: FnOnce() -> Option<Vec<PriceData>>,
    G: FnOnce() -> Option<PriceData>,
    N: FnOnce() -> Option<PriceData>,
{
    let mut history = Lazy::new(history);
    let out = check_bands(config, data, now, &mut history, stored)?;
    match hold_unconfirmed(config, &out, now, nav, &mut history) {
        (Some((held, nav_price)), _) => Some(Checked {
            out: held,
            held: Some((out, nav_price)),
            blind: false,
        }),
        (None, blind) => Some(Checked {
            out,
            held: None,
            blind,
        }),
    }
}

/// Calls `f` at most once and keeps its result.
pub(crate) struct Lazy<T, F: FnOnce() -> T> {
    f: Option<F>,
    v: Option<T>,
}

impl<T: Clone, F: FnOnce() -> T> Lazy<T, F> {
    fn new(f: F) -> Self {
        Lazy {
            f: Some(f),
            v: None,
        }
    }

    fn get(&mut self) -> T {
        if let Some(f) = self.f.take() {
            self.v = Some(f());
        }
        self.v.clone().unwrap()
    }
}

pub(crate) fn check_bands<F, G>(
    config: &AssetConfig,
    data: PriceData,
    now: u64,
    history: &mut Lazy<Option<Vec<PriceData>>, F>,
    stored: G,
) -> Option<PriceData>
where
    F: FnOnce() -> Option<Vec<PriceData>>,
    G: FnOnce() -> Option<PriceData>,
{
    if data.timestamp > now || now - data.timestamp > config.max_age_secs {
        return None;
    }
    match band_of(config, data.price)? {
        Band::Inside => clamp_to_cap(config, data),
        // A drop passes at once, unchanged (D14): it is below ref, so below the cap.
        Band::Below => Some(data),
        // A pump never silences the asset (D15): the newest last good price
        // (window or stored), else the cap. Either way at most the cap.
        Band::Above => {
            let from_window = if config.window_secs == 0 {
                None
            } else {
                history.get().and_then(|h| last_good(config, &h, now))
            };
            let from_store = usable_stored(config, stored(), now);
            let good = match (from_window, from_store) {
                (Some(w), Some(st)) => Some(if st.timestamp > w.timestamp { st } else { w }),
                (w, st) => w.or(st),
            };
            match good {
                Some(g) => clamp_to_cap(config, raise_old_drop(config, g, now)?),
                None => at_cap(config, &data),
            }
        }
    }
}

/// The NAV line `min(nav, ref) × (1 − disagree)` (D17), or `None` if it is
/// not positive or overflows.
pub fn nav_line(config: &AssetConfig, nav: i128) -> Option<i128> {
    let base = if nav < config.ref_price {
        nav
    } else {
        config.ref_price
    };
    let line = scaled_floor(base, config.disagree_bps)? / BPS;
    if line > 0 {
        Some(line)
    } else {
        None
    }
}

/// True if the source records confirm a fall below `line` (D17): at least
/// `CONFIRM_NUM / CONFIRM_DEN` of the positive records timestamped in
/// `[now − confirm_secs, now]` are below it. Also true (fail open) when the
/// records do not reach back to `now − confirm_secs` or none is in the span:
/// with too little history the fall passes, as in D16.
pub fn fall_confirmed(
    config: &AssetConfig,
    history: &Vec<PriceData>,
    now: u64,
    line: i128,
) -> bool {
    let from = now.saturating_sub(config.confirm_secs);
    let mut total: u32 = 0;
    let mut below: u32 = 0;
    for r in history.iter() {
        if r.timestamp > now || r.price <= 0 || r.timestamp < from {
            continue;
        }
        total += 1;
        if r.price < line {
            below += 1;
        }
    }
    !history_sufficient(config, history, now) || below * CONFIRM_DEN >= total * CONFIRM_NUM
}

/// True if the records reach back to `now − confirm_secs` and at least one
/// positive record lies in that span: the only case in which `fall_confirmed`
/// decides on data and not by failing open.
pub fn history_sufficient(config: &AssetConfig, history: &Vec<PriceData>, now: u64) -> bool {
    let from = now.saturating_sub(config.confirm_secs);
    let mut reaches_back = false;
    let mut total: u32 = 0;
    for r in history.iter() {
        if r.timestamp > now || r.price <= 0 {
            continue;
        }
        if r.timestamp <= from {
            reaches_back = true;
        }
        if r.timestamp >= from {
            total += 1;
        }
    }
    reaches_back && total > 0
}

/// The NAV check (D17) of an answer `out`: `Some((held, nav))` if a fall
/// below the NAV line is not confirmed by the source records, else `None`
/// (the answer stands). Anything missing (no NAV check, no fresh positive
/// NAV, no history, an overflow) gives `None`: the NAV can never make the
/// answer lower, and a NAV above the ref never lifts the line above
/// `ref × (1 − disagree)`, below the cap.
pub(crate) fn hold_unconfirmed<F, N>(
    config: &AssetConfig,
    out: &PriceData,
    now: u64,
    nav: N,
    history: &mut Lazy<Option<Vec<PriceData>>, F>,
) -> (Option<(PriceData, i128)>, bool)
where
    F: FnOnce() -> Option<Vec<PriceData>>,
    N: FnOnce() -> Option<PriceData>,
{
    // The second value is `blind`: the check was warranted but the history was
    // too short (or unreadable), so the fall passed unchecked.
    let none = (None, false);
    if config.nav_asset.asset().is_none() || config.disagree_bps == 0 {
        return none;
    }
    // Cheap pre-check: no NAV read unless the answer is below ref × (1 − disagree).
    match (
        out.price.checked_mul(BPS),
        scaled_floor(config.ref_price, config.disagree_bps),
    ) {
        (Some(p), Some(limit)) if p < limit => {}
        _ => return none,
    }
    let Some(n) = nav() else {
        return none;
    };
    if n.price <= 0 || n.timestamp > now || now - n.timestamp > config.nav_max_age_secs {
        return none;
    }
    let Some(line) = nav_line(config, n.price) else {
        return none;
    };
    if out.price >= line {
        return none;
    }
    let Some(records) = history.get() else {
        return (None, true);
    };
    if fall_confirmed(config, &records, now, line) {
        return (None, !history_sufficient(config, &records, now));
    }
    (
        Some((
            PriceData {
                price: line,
                timestamp: out.timestamp,
            },
            n.price,
        )),
        false,
    )
}

/// The standby answer (D19) when the source has no usable price: from the
/// stored last good price `stored` (written by `poke` from a fresh source
/// record, at most the cap) and the NAV, never from either alone.
///
/// - Off unless the asset has a NAV feed and `fallback_secs > 0`.
/// - `stored` must be positive, not in the future, at or below the hard band,
///   and at most `fallback_secs` old (an outage is bridged for a bounded time,
///   then the answer is `None` again, D3). Its timestamp is returned, so Blend
///   sees the age of the last real source price.
/// - The NAV (read only then) must be fresh within `nav_max_age_secs`,
///   positive, and at least `min(stored, ref) × (1 − disagree)`: a NAV that
///   disagrees by more than that gives `None`, so the NAV alone can lower the
///   answer by at most `disagree` below the last source price or the ref.
/// - The answer is `max(min(nav, stored), min(nav, ref) × (1 − disagree))`:
///   at most the stored price (so at most the cap, B_max unchanged) unless the
///   D17 NAV line holds a stored fall up, and the line is below
///   `ref × (1 − disagree)`, below the cap.
///
/// Returns the answer and the NAV used.
pub fn standby_price<N>(
    config: &AssetConfig,
    stored: Option<PriceData>,
    now: u64,
    nav: N,
) -> Option<(PriceData, i128)>
where
    N: FnOnce() -> Option<PriceData>,
{
    config.nav_asset.asset()?;
    if config.fallback_secs == 0 || config.disagree_bps == 0 {
        return None;
    }
    let s = stored?;
    if s.price <= 0
        || s.timestamp > now
        || now - s.timestamp > config.fallback_secs
        || !not_above(config, s.price)
    {
        return None;
    }
    let n = nav()?;
    if n.price <= 0 || n.timestamp > now || now - n.timestamp > config.nav_max_age_secs {
        return None;
    }
    let anchor = if s.price < config.ref_price {
        s.price
    } else {
        config.ref_price
    };
    // The NAV may not disagree with the last source price (or the ref) by more than `disagree`.
    if n.price.checked_mul(BPS)? < scaled_floor(anchor, config.disagree_bps)? {
        return None;
    }
    let low = if n.price < s.price { n.price } else { s.price };
    let line = nav_line(config, n.price)?;
    let price = if low > line { low } else { line };
    // `low <= stored <= cap` and `line < ref`: at most the cap, but clamp anyway.
    let out = clamp_to_cap(
        config,
        PriceData {
            price,
            timestamp: s.timestamp,
        },
    )?;
    Some((out, n.price))
}

/// `price` at `from` decimals in `to` decimals (rounded down), or `None` on overflow.
pub fn rescale(price: i128, from: u32, to: u32) -> Option<i128> {
    if from == to {
        Some(price)
    } else if from < to {
        price.checked_mul(10i128.checked_pow(to - from)?)
    } else {
        Some(price / 10i128.checked_pow(from - to)?)
    }
}

/// A fallback below the lower band that is older than `window_secs` is raised
/// to the lower band edge (D16). A record pushed down once and then pinned by
/// holding the source above the hard band stands in for at most the window.
pub(crate) fn raise_old_drop(config: &AssetConfig, g: PriceData, now: u64) -> Option<PriceData> {
    if band_of(config, g.price)? != Band::Below || now - g.timestamp <= config.window_secs {
        return Some(g);
    }
    let floor = floor_price(config)?;
    Some(PriceData {
        price: if g.price > floor { g.price } else { floor },
        timestamp: g.timestamp,
    })
}

/// What `poke` stores for a fresh guarded source record (D16): the record
/// clamped to the cap if it is at or below the hard band, else nothing.
pub fn storable(config: &AssetConfig, data: &PriceData, now: u64) -> Option<PriceData> {
    if data.timestamp > now || now - data.timestamp > config.max_age_secs {
        return None;
    }
    match band_of(config, data.price)? {
        Band::Above => None,
        _ => clamp_to_cap(config, data.clone()),
    }
}

/// The lowest ref a downward `set_ref_price` may set with a fresh source
/// price `p_src` (D16): the new cap `ref × (1 + cap)` may not fall below it.
/// Returns true if `new_ref` is allowed.
pub fn ref_covers_source(config: &AssetConfig, new_ref: i128, p_src: i128) -> bool {
    match (
        scaled_limit(new_ref, config.cap_bps),
        p_src.checked_mul(BPS),
    ) {
        (Some(cap_scaled), Some(src_scaled)) => cap_scaled >= src_scaled,
        _ => false,
    }
}

/// True if the cap of `new_ref` covers every positive, not-future record of
/// the source's recent history (D13): a downward `set_ref_price` may then skip
/// the step limit, because it cannot clip any price the source showed in that
/// window. `false` for no usable record: with nothing to compare, the cut is
/// rate-limited like any other.
pub fn ref_covers_records(
    config: &AssetConfig,
    new_ref: i128,
    records: &Vec<PriceData>,
    now: u64,
) -> bool {
    let mut any = false;
    for r in records.iter() {
        if r.price <= 0 || r.timestamp > now {
            continue;
        }
        any = true;
        if !ref_covers_source(config, new_ref, r.price) {
            return false;
        }
    }
    any
}

pub(crate) fn validate(config: &AssetConfig) -> bool {
    if config.ref_price <= 0
        || config.max_ref_step_bps > MAX_REF_STEP_BPS
        || config.min_ref_interval_secs < MIN_REF_INTERVAL_SECS
    {
        return false;
    }
    let nav_ok = match config.nav_asset {
        NavAsset::Off => {
            config.disagree_bps == 0
                && config.confirm_secs == 0
                && config.nav_max_age_secs == 0
                && config.fallback_secs == 0
        }
        NavAsset::Feed(_) => {
            config.mode == PriceMode::Guarded
                && config.disagree_bps > 0
                && (config.disagree_bps as i128) < BPS
                && config.confirm_secs > 0
                && config.nav_max_age_secs > 0
                && config.nav_max_age_secs < BLEND_MAX_PRICE_AGE_SECS
                && config.fallback_secs < BLEND_MAX_PRICE_AGE_SECS
        }
    };
    if !nav_ok {
        return false;
    }
    match config.mode {
        PriceMode::Fixed => {
            config.cap_bps == 0
                && config.hard_band_bps == 0
                && config.low_band_bps == 0
                && config.window_secs == 0
                && config.max_age_secs == 0
        }
        PriceMode::Guarded => {
            config.cap_bps <= config.hard_band_bps
                && config.low_band_bps as i128 <= BPS
                && config.window_secs < BLEND_MAX_PRICE_AGE_SECS
                && config.max_age_secs > 0
                && config.max_age_secs < BLEND_MAX_PRICE_AGE_SECS
                && scaled_limit(config.ref_price, config.hard_band_bps).is_some()
        }
    }
}

/// True if moving `old` to `new` stays within `step_bps` of `old`.
pub(crate) fn within_step(old: i128, new: i128, step_bps: u32) -> bool {
    let Some(diff) = new.checked_sub(old).and_then(|d| d.checked_abs()) else {
        return false;
    };
    match (diff.checked_mul(BPS), old.checked_mul(step_bps as i128)) {
        (Some(lhs), Some(rhs)) => lhs <= rhs,
        _ => false,
    }
}
