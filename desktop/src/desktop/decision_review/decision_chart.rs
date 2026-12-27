use super::*;
use crate::api::{Client, Discussion, WarmupRead};
use ely_finance::Candle;

#[derive(Clone, Copy)]
pub(super) struct DecisionChart {
    source: Uuid,
    item: Uuid,
    view: Uuid,
    decision: Uuid,
    fill: Uuid,
    key: ChartKey,
    chart_at: i64,
    viewport: Option<(i64, i64)>,
    pub(super) approved_at: i64,
}

pub(super) struct ChartEvidence {
    pub(super) chart: Option<Entity<Chart>>,
    source: String,
    decision: String,
    version: String,
    execution: Option<String>,
    has_later_bars: bool,
}

impl ChartEvidence {
    window_replay_fixture!(
        inspect,
        pub(super) fn inspect_for_replay(&self, masked: bool) -> serde_json::Value {
            serde_json::json!({ "masked": masked, "source": self.source, "decision": self.decision,
                "version": self.version, "execution": self.execution })
        }
    );
}

impl DecisionChart {
    pub(super) fn from_fill(page: &Snapshot, fill: &Entry) -> Option<Self> {
        let refs = &fill.refs;
        let mut target = Self {
            item: refs.item_ref?,
            view: refs.view_ref?,
            decision: refs.decision_ref?,
            fill: refs.fill_ref?,
            source: Uuid::nil(),
            key: ChartKey::default(),
            chart_at: 0,
            viewport: None,
            approved_at: 0,
        };
        let (plan, approval) = target.order(page)?;
        target.source = Self::get_chart_source(page, plan, approval)?;
        let (source, discussion) = target.discussion(page)?;
        target.key = discussion.supported_key()?;
        target.chart_at = discussion.as_of_ms;
        target.viewport = Self::get_viewport(source);
        target.approved_at = approval.known_at_ms;
        (target.chart_at <= target.approved_at && target.approved_at <= fill.known_at_ms)
            .then_some(target)
    }

    fn order(self, page: &Snapshot) -> Option<(&Entry, &Entry)> {
        let matches_item = |row: &&Entry| {
            row.refs.item_ref == Some(self.item) && row.refs.view_ref == Some(self.view)
        };
        let plan = page
            .timeline
            .iter()
            .filter(matches_item)
            .find(|row| row.kind == "proposal")?;
        let approval = page.timeline.iter().filter(matches_item).find(|row| {
            row.kind == "decision"
                && row.refs.decision_ref == Some(self.decision)
                && row.action.as_deref() == Some("approve")
                && row.outcome.as_deref() == Some("accepted")
        })?;
        Some((plan, approval))
    }

    fn get_chart_source(page: &Snapshot, plan: &Entry, approval: &Entry) -> Option<Uuid> {
        let input = plan.refs.source_event_ref.or(plan.refs.event_ref)?;
        let row = page.timeline.iter().find(|row| {
            row.kind == "discussion"
                && row.role.as_deref() == Some("user")
                && row.refs.event_ref == Some(input)
                && row.known_at_ms <= approval.known_at_ms
        })?;
        row.refs.chart_source_ref.or(Some(input))
    }

    fn discussion(self, page: &Snapshot) -> Option<(&Entry, Discussion)> {
        let source = page.timeline.iter().find(|row| {
            row.kind == "discussion"
                && row.role.as_deref() == Some("user")
                && row.refs.event_ref == Some(self.source)
        })?;
        let discussion = serde_json::from_value::<Discussion>(source.discussion.clone()?).ok()?;
        let key = discussion.supported_key()?;
        (discussion.as_of_ms <= source.at_ms
            && !discussion.annotations.is_empty()
            && discussion
                .annotations
                .iter()
                .all(|mark| mark.is_valid_for(key.instrument)))
        .then_some((source, discussion))
    }

    fn get_viewport(source: &Entry) -> Option<(i64, i64)> {
        let view = source.chart_viewport.as_ref()?;
        (view.visible_from_ms >= 0 && view.visible_to_ms > view.visible_from_ms)
            .then_some((view.visible_from_ms, view.visible_to_ms))
    }

    pub(super) fn read_bars(self, client: &Client, cutoff: i64, masked: bool) -> Vec<Candle> {
        let interval = self.key.interval;
        let align = |time: i64| time.div_euclid(interval.ms()) * interval.ms();
        let history_end = self
            .viewport
            .map_or(self.chart_at, |(_, end)| end.min(self.chart_at));
        let Some(page) = CandlePage::before(interval, align(history_end))
            .filter(|page| page.limit(interval) > 0)
        else {
            return Vec::new();
        };
        let Ok(mut bars) = client.get_candle_page(self.key, page) else {
            return Vec::new();
        };
        if self
            .viewport
            .is_some_and(|(start, _)| start < page.start_ms)
        {
            let mut older = client
                .get_candle_warmup(
                    self.key,
                    WarmupRead {
                        as_of_ms: history_end,
                        before_ms: page.start_ms,
                    },
                )
                .bars;
            older.append(&mut bars);
            bars = older;
        }
        if !masked {
            let start = align(self.chart_at);
            if let Some(page) =
                CandlePage::after(interval, start, cutoff).filter(|page| page.limit(interval) > 0)
                && let Ok(later) = client.get_candle_page(self.key, page)
            {
                bars.extend(later);
            }
        }
        bars
    }

    pub(super) fn restore(
        self,
        page: &Snapshot,
        bars: Vec<Candle>,
        masked: bool,
        cx: &mut Context<Desktop>,
    ) -> Option<ChartEvidence> {
        let (plan, approval) = self.order(page)?;
        let (source, discussion) = self.discussion(page)?;
        if Self::get_chart_source(page, plan, approval) != Some(self.source)
            || approval.known_at_ms != self.approved_at
            || source.known_at_ms > self.approved_at
            || discussion.supported_key()? != self.key
            || discussion.as_of_ms != self.chart_at
            || Self::get_viewport(source) != self.viewport
        {
            return None;
        }
        let version = plan
            .plan
            .as_ref()
            .and_then(|plan| plan.system_version_ref)
            .and_then(|id| {
                page.timeline.iter().find(|row| {
                    row.kind == "system_version"
                        && row.refs.version_ref == Some(id)
                        && row.known_at_ms <= self.approved_at
                })
            });
        let execution = if masked {
            None
        } else {
            let fill = page.timeline.iter().find(|row| {
                row.kind == "fill"
                    && row.refs.fill_ref == Some(self.fill)
                    && row.refs.decision_ref == Some(self.decision)
            })?;
            Some(format!("{} UTC · {}", time(fill.at_ms), fill.description()))
        };
        let interval = self.key.interval.ms();
        let latest = bars.last().map(|bar| bar.time.as_millisecond() + interval);
        let chart = latest.map(|latest| {
            let mut chart = Chart::new_market_chart(self.key, bars, self.chart_at.max(latest));
            chart.reset();
            chart.replaying = true;
            chart.can_edit_drawings = false;
            if let Some((start, end)) = self.viewport {
                chart.restore_review_viewport(start, if masked { end } else { end.max(latest) });
            } else if masked || latest <= self.chart_at {
                chart.reveal_annotation(discussion.annotations[0]);
            } else {
                let first_mark = discussion
                    .annotations
                    .iter()
                    .map(|mark| mark.start_ms())
                    .min()
                    .unwrap();
                chart.restore_review_viewport((first_mark - 12 * interval).max(0), latest);
            }
            for mark in discussion.annotations {
                chart.drawings.add(mark);
            }
            cx.new(|_| chart)
        });
        Some(ChartEvidence {
            chart,
            source: source.text.clone(),
            decision: plan.description(),
            version: version.map_or_else(
                || "系统版本的原文暂不可查".into(),
                |version| format!("{} · {}", version.title(), version.text),
            ),
            execution,
            has_later_bars: latest.is_some_and(|last| last > self.chart_at),
        })
    }

    pub(super) fn render(self, evidence: &ChartEvidence, p: &Palette) -> Div {
        let market = format!(
            "Hyperliquid 主网永续公开行情 · {} {} · 原图截面 {} UTC",
            self.key.instrument.label(),
            self.key.interval.label(),
            time(self.chart_at)
        );
        div()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .child(
                div()
                    .id("decision-chart-evidence")
                    .px(px(24.))
                    .py(px(10.))
                    .max_h(px(200.))
                    .overflow_y_scroll()
                    .child(div().text_color(rgb(p.muted)).child(market))
                    .child(div().child(format!("附图原话 · {}", evidence.source)))
                    .child(div().child(format!("批准计划 · {}", evidence.decision)))
                    .child(div().child(evidence.version.clone()))
                    .when_some(evidence.execution.clone(), |d, execution| {
                        d.child(div().child(execution))
                    }),
            )
            .when_some(evidence.chart.clone(), |d, chart| {
                d.child(div().flex_1().min_h_0().child(chart))
            })
            .when(evidence.chart.is_none(), |d| {
                d.child(div().px(px(24.)).child("此截面的已收盘行情暂不可用。"))
            })
            .when(
                evidence.execution.is_some() && !evidence.has_later_bars,
                |d| d.child(div().px(px(24.)).child("后续已收盘行情暂不可用。")),
            )
    }
}
