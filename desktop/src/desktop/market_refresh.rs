use super::*;
use crate::api::{CandlePage, LiveCandle, LiveCandleStatus};
use ely_finance::Candle;
use std::time::Instant;

const POLL_INTERVAL: Duration = Duration::from_secs(1);
const LIVE_EXPIRY: Duration = Duration::from_secs(8);
const PAGE_RETRY: Duration = Duration::from_secs(4);
const MAX_REPAIR_BACKOFF_POWER: u32 = 6;
const UNSUPPORTED_RETRY: Duration = Duration::from_secs(30);

#[derive(Default)]
pub(super) struct MarketReads {
    generation: u64,
    live: bool,
    page: Option<MarketPage>,
}

impl MarketReads {
    pub(super) fn invalidate(&mut self) {
        self.generation += 1;
        self.live = false;
        self.page = None;
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct ChartRead {
    index: usize,
    key: ChartKey,
    generation: u64,
    access_generation: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct WarmupTarget {
    index: usize,
    access_generation: u64,
    market_generation: Option<u64>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MarketPage {
    Older(CandlePage),
    Forward(CandlePage),
    Repair(CandlePage),
}

impl MarketPage {
    fn window(self) -> CandlePage {
        match self {
            Self::Older(page) | Self::Forward(page) | Self::Repair(page) => page,
        }
    }
}

struct CandleRepair {
    page: CandlePage,
    backoff_power: u32,
    retry_at: Instant,
}

impl CandleRepair {
    fn new(page: CandlePage, backoff_power: u32, now: Instant) -> Self {
        let backoff_power = backoff_power.min(MAX_REPAIR_BACKOFF_POWER);
        let retry_at = now + PAGE_RETRY * (1 << backoff_power);
        Self {
            page,
            backoff_power,
            retry_at,
        }
    }
}

pub(super) struct MarketStream {
    older_before_ms: i64,
    older_unavailable: bool,
    older_failed: bool,
    forward_from_ms: i64,
    repair: Vec<CandleRepair>,
    page_retry_at: Option<Instant>,
    live_retry_at: Option<Instant>,
    last_observation: Option<(i64, Instant)>,
    status: Option<LiveCandleStatus>,
    latest: Option<Candle>,
    boundary_ms: i64,
}

impl MarketStream {
    pub(super) fn new(older_before_ms: i64, last_closed_ms: i64) -> Self {
        Self {
            older_before_ms,
            older_unavailable: false,
            older_failed: false,
            forward_from_ms: last_closed_ms,
            repair: Vec::new(),
            page_retry_at: None,
            live_retry_at: None,
            last_observation: None,
            status: None,
            latest: None,
            boundary_ms: last_closed_ms,
        }
    }

    fn update_observation(&mut self, response: Result<Option<LiveCandle>, String>, now: Instant) {
        let response = match response {
            Ok(Some(response)) => response,
            Ok(None) => {
                self.status = None;
                self.latest = None;
                self.live_retry_at = Some(now + UNSUPPORTED_RETRY);
                return;
            }
            Err(_) => {
                self.status = Some(match self.status {
                    Some(LiveCandleStatus::Disabled) => LiveCandleStatus::Disabled,
                    Some(LiveCandleStatus::Live | LiveCandleStatus::Stale) => {
                        LiveCandleStatus::Stale
                    }
                    _ => LiveCandleStatus::Unavailable,
                });
                self.latest = None;
                return;
            }
        };
        if let Some((previous_ms, _)) = self.last_observation
            && response.observed_at_ms < previous_ms
        {
            return;
        }
        if self
            .last_observation
            .is_none_or(|(ms, _)| ms < response.observed_at_ms)
        {
            self.last_observation = Some((response.observed_at_ms, now));
        }
        self.status = Some(response.status);
        self.latest = response.candle;
        self.expire_live(now);
    }

    fn expire_live(&mut self, now: Instant) {
        if self.status == Some(LiveCandleStatus::Live)
            && self
                .last_observation
                .is_some_and(|(_, changed)| now - changed >= LIVE_EXPIRY)
        {
            self.status = Some(LiveCandleStatus::Stale);
            self.latest = None;
        }
    }

    fn should_reconcile(&self) -> bool {
        self.status
            .is_some_and(|status| status != LiveCandleStatus::Disabled)
    }

    fn update_boundary(&mut self, interval: Interval) {
        if self.should_reconcile() {
            let now_ms = jiff::Timestamp::now().as_millisecond();
            let observed_ms = self.last_observation.map_or(0, |(ms, _)| ms);
            let boundary_ms = now_ms.max(observed_ms).div_euclid(interval.ms()) * interval.ms();
            self.boundary_ms = self.boundary_ms.max(boundary_ms);
        }
    }

    fn next_page(&self, interval: Interval, older_near: bool, now: Instant) -> Option<MarketPage> {
        if self.page_retry_at.is_some_and(|retry| now < retry) {
            return None;
        }
        if self.should_reconcile()
            && let Some(page) = CandlePage::after(interval, self.forward_from_ms, self.boundary_ms)
        {
            return Some(MarketPage::Forward(page));
        }
        if older_near
            && !self.older_unavailable
            && let Some(page) = CandlePage::before(interval, self.older_before_ms)
        {
            return Some(MarketPage::Older(page));
        }
        if self.should_reconcile() {
            return self
                .repair
                .iter()
                .find(|gap| now >= gap.retry_at)
                .map(|gap| MarketPage::Repair(gap.page));
        }
        None
    }

    fn record_page(
        &mut self,
        interval: Interval,
        request: MarketPage,
        bars: &[Candle],
        now: Instant,
    ) {
        let page = request.window();
        let backoff_power = match request {
            MarketPage::Older(_) => {
                self.older_failed = false;
                if bars.is_empty() {
                    self.older_unavailable = true;
                } else {
                    self.older_before_ms = self.older_before_ms.min(page.start_ms);
                }
                return;
            }
            MarketPage::Forward(_) => {
                self.forward_from_ms = page.end_ms;
                0
            }
            MarketPage::Repair(_) => {
                let index = self
                    .repair
                    .iter()
                    .position(|gap| gap.page == page)
                    .expect("scheduled repair");
                self.repair.remove(index).backoff_power + 1
            }
        };
        if bars.len() < page.limit(interval) {
            self.repair.extend(
                missing_windows(page, interval, bars)
                    .into_iter()
                    .map(|gap| CandleRepair::new(gap, backoff_power, now)),
            );
        }
    }

    fn record_page_failure(&mut self, request: MarketPage, now: Instant) {
        if let MarketPage::Repair(page) = request {
            let gap = self
                .repair
                .iter_mut()
                .find(|gap| gap.page == page)
                .expect("scheduled repair");
            *gap = CandleRepair::new(page, gap.backoff_power + 1, now);
        } else {
            self.page_retry_at = Some(now + PAGE_RETRY);
            if matches!(request, MarketPage::Older(_)) {
                self.older_failed = true;
            }
        }
    }

    fn apply_forming(&self, chart: &mut Chart) -> bool {
        chart.update_forming_candle(self.latest, self.should_reconcile())
    }

    fn live_label(&self, chart: &Chart) -> Option<&'static str> {
        use LiveCandleStatus::*;
        Some(match self.status? {
            Connecting => "实时连接中",
            Live if chart
                .forming_candle()
                .is_some_and(|bar| bar.time.as_millisecond() < self.boundary_ms)
                || chart.last_closed_ms() < self.boundary_ms =>
            {
                "收盘对账中"
            }
            Live if chart.forming_candle().is_some() => "实时 · 形成中",
            Live => "实时 · 等待成交",
            Stale if chart.forming_candle().is_some() => "行情滞后 · 未确认",
            Stale => "实时行情滞后",
            Unavailable => "实时行情暂不可用",
            Disabled => "实时行情已停用",
        })
    }
}

// The forward cursor can reach recent bars even when an earlier bucket is absent.
// Record its exact window for a retry without replacing the rest of the cache.
fn missing_windows(page: CandlePage, interval: Interval, bars: &[Candle]) -> Vec<CandlePage> {
    let mut start_ms = page.start_ms;
    let mut missing = Vec::new();
    for bar in bars {
        let open = bar.time.as_millisecond();
        if start_ms < open {
            missing.push(CandlePage {
                start_ms,
                end_ms: open,
            });
        }
        start_ms = open + interval.ms();
    }
    if start_ms < page.end_ms {
        missing.push(CandlePage {
            start_ms,
            end_ms: page.end_ms,
        });
    }
    missing
}

impl Session {
    fn active_market_key(&self, cx: &App) -> Option<ChartKey> {
        if !self.ready
            || (self.market_loading && self.market.pair.is_none())
            || self.history_chart.is_some()
        {
            return None;
        }
        let entity = self.visible_chart()?;
        let key = entity.read(cx).market_key()?;
        let cached = self.market.charts.get(&key)?;
        (entity.entity_id() == cached.entity.entity_id()).then_some(key)
    }

    pub(in crate::desktop) fn live_price_warning(&self, chart: &Chart) -> Option<&'static str> {
        if self.history_chart.is_some() {
            return None;
        }
        let stream = &self.market.charts.get(&chart.market_key()?)?.stream;
        match stream.status? {
            LiveCandleStatus::Stale => stream.live_label(chart),
            LiveCandleStatus::Disabled | LiveCandleStatus::Unavailable
                if chart.forming_candle().is_some() =>
            {
                stream.live_label(chart)
            }
            _ => None,
        }
    }

    pub(in crate::desktop) fn market_chart_labels(
        &self,
        chart: &Chart,
    ) -> (Option<&'static str>, Option<&'static str>) {
        if self.remote.is_none()
            || self.history_chart.is_some()
            || (self.market_loading && self.market.pair.is_none())
        {
            return (None, None);
        }
        let Some(cached) = chart
            .market_key()
            .and_then(|key| self.market.charts.get(&key))
        else {
            return (None, None);
        };
        let stream = &cached.stream;
        let history = if matches!(cached.reads.page, Some(MarketPage::Older(_))) {
            Some("正在补载历史…")
        } else if chart.should_load_older_market() {
            if stream.older_failed {
                Some("历史读取中断 · 将重试")
            } else if stream.older_unavailable || stream.older_before_ms == 0 {
                Some("已到可用历史左缘")
            } else {
                None
            }
        } else {
            None
        };
        (stream.live_label(chart), history)
    }
}

impl Desktop {
    fn warmup_target(
        &self,
        entity: &Entity<Chart>,
        key: ChartKey,
        cx: &App,
    ) -> Option<WarmupTarget> {
        let index = self.current;
        let session = &self.sessions[index];
        if self.trade_replay.is_some() || session.remote.is_none() {
            return None;
        }
        let market_generation = if let Some(snapshot) = &session.history_chart {
            (snapshot.chart.as_ref() == Some(entity)).then_some(())?;
            None
        } else {
            let active = session.active_market_key(cx)?;
            let cached = session.market.charts.get(&key)?;
            ((active == key || session.pair_key(cx) == Some(key)) && cached.entity == *entity)
                .then_some(())?;
            Some(cached.reads.generation)
        };
        Some(WarmupTarget {
            index,
            access_generation: session.result_poll.access_generation,
            market_generation,
        })
    }

    pub(in crate::desktop) fn retry_candle_warmup(
        &mut self,
        entity: &Entity<Chart>,
        cx: &mut Context<Self>,
    ) {
        let chart = entity.read(cx);
        let (Some(key), Some(read)) = (
            chart.market_key(),
            chart.warmup.and_then(|warmup| warmup.retry),
        ) else {
            return;
        };
        if chart.warmup_loading {
            return;
        }
        let Some(target) = self.warmup_target(entity, key, cx) else {
            return;
        };
        let client = self.sessions[target.index]
            .remote
            .as_ref()
            .unwrap()
            .0
            .clone();
        entity.update(cx, |chart, cx| {
            chart.warmup_loading = true;
            cx.notify();
        });
        let entity = entity.downgrade();
        let task = cx.background_spawn(async move { client.get_candle_warmup(key, read) });
        cx.spawn(async move |this, cx| {
            let mut pages = Some(task.await);
            loop {
                let done = this.update(cx, |app, cx| {
                    let Some(entity) = entity.upgrade() else {
                        return true;
                    };
                    let current = app.warmup_target(&entity, key, cx) == Some(target);
                    if current && !entity.read(cx).can_apply_candle_warmup() {
                        return false;
                    }
                    if current {
                        let pages = pages.take().expect("completed warmup read");
                        if target.market_generation.is_some() {
                            let cached = app.sessions[target.index]
                                .market
                                .charts
                                .get_mut(&key)
                                .unwrap();
                            if pages.older_before_ms < cached.stream.older_before_ms {
                                cached.stream.older_before_ms = pages.older_before_ms;
                                cached.stream.older_unavailable = false;
                                cached.stream.older_failed = false;
                            }
                        }
                        entity.update(cx, |chart, _| chart.apply_candle_warmup(pages));
                    }
                    entity.update(cx, |chart, cx| {
                        chart.warmup_loading = false;
                        cx.notify();
                    });
                    cx.notify();
                    true
                });
                if done.unwrap_or(true) {
                    break;
                }
                cx.background_executor()
                    .timer(Duration::from_millis(100))
                    .await;
            }
        })
        .detach();
        cx.notify();
    }

    pub(super) fn start_market_refresh(&self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(POLL_INTERVAL).await;
                if this.update(cx, Self::refresh_market).is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    pub(super) fn refresh_market(&mut self, cx: &mut Context<Self>) {
        if self.trade_replay.is_some() {
            return;
        }
        let index = self.current;
        let session = &self.sessions[index];
        let Some(active) = session.active_market_key(cx) else {
            return;
        };
        let companion = session
            .pair_key(cx)
            .filter(|key| session.market.charts.contains_key(key));
        for key in std::iter::once(active).chain(companion) {
            self.refresh_market_chart(index, key, cx);
        }
    }

    fn refresh_market_chart(&mut self, index: usize, key: ChartKey, cx: &mut Context<Self>) {
        let session = &mut self.sessions[index];
        let Some((client, _)) = session.remote.clone() else {
            return;
        };
        let cached = session.market.charts.get_mut(&key).unwrap();
        let read = ChartRead {
            index,
            key,
            generation: cached.reads.generation,
            access_generation: session.result_poll.access_generation,
        };
        let now = Instant::now();
        let old_label = cached.stream.live_label(cached.entity.read(cx));
        cached.stream.expire_live(now);
        cached.stream.update_boundary(key.interval);
        Self::apply_market_forming(cached, old_label, cx);
        let chart = cached.entity.read(cx);
        let page = if cached.reads.page.is_none() && chart.can_update_market() {
            cached.stream.next_page(
                key.interval,
                !chart.warmup_loading && chart.should_load_older_market(),
                now,
            )
        } else {
            None
        };
        if !cached.reads.live && cached.stream.live_retry_at.is_none_or(|retry| now >= retry) {
            cached.reads.live = true;
            Self::read_live_market(client.clone(), read, cx);
        }
        if let Some(page) = page {
            cached.reads.page = Some(page);
            Self::read_market_page(client, read, page, cx);
            if matches!(page, MarketPage::Older(_)) {
                cx.notify();
            }
        }
    }

    fn apply_market_forming(cached: &CachedChart, old_label: Option<&str>, cx: &mut Context<Self>) {
        cached.entity.update(cx, |chart, cx| {
            if cached.stream.apply_forming(chart) {
                cx.notify();
            }
        });
        if cached.stream.live_label(cached.entity.read(cx)) != old_label {
            cx.notify();
        }
    }

    fn accepts_market_read(&self, read: ChartRead, cx: &App) -> bool {
        let session = &self.sessions[read.index];
        self.trade_replay.is_none()
            && self.current == read.index
            && session
                .active_market_key(cx)
                .is_some_and(|key| key == read.key || session.pair_key(cx) == Some(read.key))
    }

    fn read_live_market(client: Client, read: ChartRead, cx: &mut Context<Self>) {
        let task = cx.background_spawn(async move { client.get_live_candle(read.key) });
        cx.spawn(async move |this, cx| {
            let response = task.await;
            let _ = this.update(cx, |app, cx| {
                let session = &mut app.sessions[read.index];
                if session.result_poll.access_generation != read.access_generation {
                    return;
                }
                let Some(cached) = session.market.charts.get_mut(&read.key) else {
                    return;
                };
                let reads = &mut cached.reads;
                if reads.generation != read.generation {
                    return;
                }
                reads.live = false;
                if !app.accepts_market_read(read, cx) {
                    return;
                }
                let cached = app.sessions[read.index]
                    .market
                    .charts
                    .get_mut(&read.key)
                    .unwrap();
                let old_label = cached.stream.live_label(cached.entity.read(cx));
                cached.stream.update_observation(response, Instant::now());
                cached.stream.update_boundary(read.key.interval);
                Self::apply_market_forming(cached, old_label, cx);
            });
        })
        .detach();
    }

    fn read_market_page(
        client: Client,
        read: ChartRead,
        request: MarketPage,
        cx: &mut Context<Self>,
    ) {
        let task =
            cx.background_spawn(async move { client.get_candle_page(read.key, request.window()) });
        cx.spawn(async move |this, cx| {
            let response = task.await;
            let _ = this.update(cx, |app, cx| {
                let session = &mut app.sessions[read.index];
                if session.result_poll.access_generation != read.access_generation {
                    return;
                }
                let Some(cached) = session.market.charts.get_mut(&read.key) else {
                    return;
                };
                let reads = &mut cached.reads;
                if reads.generation != read.generation || reads.page != Some(request) {
                    return;
                }
                reads.page = None;
                if !app.accepts_market_read(read, cx) {
                    return;
                }
                let session = &mut app.sessions[read.index];
                let draft_cutoff = session
                    .draft_discussion(cx)
                    .filter(|draft| draft.supported_key() == Some(read.key))
                    .map(|draft| draft.as_of_ms);
                let cached = session.market.charts.get_mut(&read.key).unwrap();
                let now = Instant::now();
                if matches!(request, MarketPage::Older(_)) {
                    cx.notify();
                }
                if !cached.entity.read(cx).can_update_market() {
                    return;
                }
                match response {
                    Ok(bars) => {
                        cached
                            .stream
                            .record_page(read.key.interval, request, &bars, now);
                        cached.entity.update(cx, |chart, cx| {
                            let changed = chart.merge_closed_candles(bars, draft_cutoff);
                            let forming_changed = cached.stream.apply_forming(chart);
                            if changed || forming_changed {
                                cx.notify();
                            }
                        });
                    }
                    Err(_) => cached.stream.record_page_failure(request, now),
                }
            });
        })
        .detach();
    }
}

#[cfg(test)]
mod tests {
    use super::{
        Candle, CandlePage, Instant, Interval, LIVE_EXPIRY, LiveCandle, LiveCandleStatus,
        MarketPage, MarketStream, PAGE_RETRY,
    };
    use jiff::Timestamp;

    fn bar_for_tests(open: i64) -> Candle {
        Candle::new(
            Timestamp::from_millisecond(open).unwrap(),
            (100., 120., 90., 110.),
            2.,
        )
    }

    #[test]
    fn forward_reconciliation_repairs_only_missing_slots() {
        let interval = Interval::H1;
        let hour = interval.ms();
        let now = Instant::now();
        let mut stream = MarketStream::new(hour, 2 * hour);
        stream.status = Some(LiveCandleStatus::Live);
        stream.boundary_ms = 5 * hour;
        let page = CandlePage {
            start_ms: 2 * hour,
            end_ms: 5 * hour,
        };
        assert!(stream.next_page(interval, false, now) == Some(MarketPage::Forward(page)));
        stream.record_page(
            interval,
            MarketPage::Forward(page),
            &[bar_for_tests(2 * hour), bar_for_tests(4 * hour)],
            now,
        );
        assert_eq!(stream.forward_from_ms, page.end_ms);
        assert!(stream.next_page(interval, false, now).is_none());
        let repair = CandlePage {
            start_ms: 3 * hour,
            end_ms: 4 * hour,
        };
        assert!(
            stream.next_page(interval, false, now + PAGE_RETRY) == Some(MarketPage::Repair(repair))
        );
        stream.record_page(
            interval,
            MarketPage::Repair(repair),
            &[bar_for_tests(3 * hour)],
            now + PAGE_RETRY,
        );
        assert!(stream.repair.is_empty());
    }

    #[test]
    fn permanent_gap_backs_off_without_delaying_other_reads() {
        let interval = Interval::H1;
        let hour = interval.ms();
        let now = Instant::now();
        let mut stream = MarketStream::new(hour, 2 * hour);
        stream.status = Some(LiveCandleStatus::Live);
        stream.boundary_ms = 6 * hour;
        let page = CandlePage {
            start_ms: 2 * hour,
            end_ms: 6 * hour,
        };
        stream.record_page(
            interval,
            MarketPage::Forward(page),
            &[bar_for_tests(3 * hour), bar_for_tests(5 * hour)],
            now,
        );
        let stuck = MarketPage::Repair(CandlePage {
            start_ms: 2 * hour,
            end_ms: 3 * hour,
        });
        let recoverable = MarketPage::Repair(CandlePage {
            start_ms: 4 * hour,
            end_ms: 5 * hour,
        });
        let first_retry = now + PAGE_RETRY;
        assert!(stream.next_page(interval, false, first_retry) == Some(stuck));
        stream.record_page(interval, stuck, &[], first_retry);
        assert!(stream.next_page(interval, false, first_retry) == Some(recoverable));
        stream.record_page(
            interval,
            recoverable,
            &[bar_for_tests(4 * hour)],
            first_retry,
        );

        stream.boundary_ms += hour;
        let rollover = MarketPage::Forward(CandlePage {
            start_ms: 6 * hour,
            end_ms: 7 * hour,
        });
        assert!(stream.next_page(interval, false, first_retry) == Some(rollover));
        stream.record_page(interval, rollover, &[bar_for_tests(6 * hour)], first_retry);
        let other_interval = Interval::M15;
        let mut other = MarketStream::new(0, 6 * hour);
        other.status = Some(LiveCandleStatus::Live);
        other.boundary_ms = 6 * hour + other_interval.ms();
        assert!(matches!(
            other.next_page(other_interval, false, first_retry),
            Some(MarketPage::Forward(_))
        ));

        let mut attempted_at = first_retry;
        for delay in [8, 16, 32, 64, 128, 256, 256] {
            let due = attempted_at + std::time::Duration::from_secs(delay);
            assert!(
                stream
                    .next_page(interval, false, due - std::time::Duration::from_millis(1))
                    .is_none()
            );
            assert!(stream.next_page(interval, false, due) == Some(stuck));
            stream.record_page_failure(stuck, due);
            attempted_at = due;
        }
    }

    #[test]
    fn repeated_or_older_observations_cannot_keep_the_stream_live() {
        let now = Instant::now();
        let mut stream = MarketStream::new(0, 0);
        let update = |ms| {
            Ok(Some(LiveCandle {
                status: LiveCandleStatus::Live,
                observed_at_ms: ms,
                candle: Some(bar_for_tests(0)),
            }))
        };
        stream.update_observation(update(100), now);
        stream.update_observation(update(99), now + LIVE_EXPIRY);
        assert_eq!(stream.last_observation, Some((100, now)));
        stream.update_observation(update(100), now + LIVE_EXPIRY);
        assert_eq!(stream.status, Some(LiveCandleStatus::Stale));
        assert!(stream.latest.is_none());
        stream.update_observation(update(101), now + LIVE_EXPIRY);
        assert_eq!(stream.status, Some(LiveCandleStatus::Live));
    }
}
