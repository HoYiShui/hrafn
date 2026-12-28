use super::{Desktop, FollowUp, WatchPanel, button, row};
use crate::{
    annotation::Instrument,
    api::{CandleHistory, ChartKey, Client, DialogueSource, Interval},
    chart::Chart,
    desktop::{HistoryChart, workspace::WorkspaceLayout},
    palette::Palette,
};
use ely_core::primitives::Tooltip;
use gpui::*;
use jiff::Timestamp;
use uuid::Uuid;

#[derive(Clone, Copy, PartialEq)]
struct ClosePair {
    message: Uuid,
    record: Uuid,
    source: DialogueSource,
    cutoff: i64,
    legs: [(ChartKey, f64); 2],
}

impl ClosePair {
    fn from_reply(reply: &FollowUp) -> Option<Self> {
        if !reply.is_published_market_reply() || reply.semantic_status != "processed" {
            return None;
        }
        let [source] = reply.event.sources.as_slice() else {
            return None;
        };
        if source.seq <= 0 || source.event_ref.is_nil() {
            return None;
        }
        let mut checks = reply.event.checks.iter().filter(|check| {
            check.sample.kind.as_deref() == Some("cross_interval_close")
                && check.disposition.as_deref() == Some("triggered")
        });
        let check = checks.next()?;
        let record = check.record_ref.filter(|id| !id.is_nil())?;
        if checks.next().is_some() {
            return None;
        }
        let sample = &check.sample;
        let (first, second) = sample.cross_interval_closes(reply.event.slot_ms)?;
        let cutoff = sample.source_time_ms?;
        Timestamp::from_millisecond(cutoff).ok()?;
        let instrument = Instrument::parse(sample.instrument.as_deref()?)?;
        let leg = |leg: &crate::api::watch::CloseLeg| {
            let interval = Interval::from_label(leg.interval.as_deref()?)?;
            let close = leg.close.parse::<f64>().ok()?;
            (leg.venue.as_deref() == Some("hyperliquid")
                && leg.network.as_deref() == Some("MAINNET")
                && leg.basis.as_deref() == Some("perpetual_trade_ohlcv")
                && cutoff >= interval.ms()
                && close.is_finite()
                && close > 0.)
                .then_some((ChartKey::new(instrument, interval), close))
        };
        Some(Self {
            message: reply.message_ref,
            record,
            source: *source,
            cutoff,
            legs: [leg(first)?, leg(second)?],
        })
    }

    fn load_leg(self, client: &Client, (key, close): (ChartKey, f64)) -> Result<Chart, String> {
        let history = client.candle_history(key, Some(self.cutoff))?;
        self.chart_for_leg(key, close, history).ok_or_else(|| {
            format!(
                "{} {} 缺少与触发凭证一致的收盘 K 线",
                key.instrument.label(),
                key.interval.label()
            )
        })
    }

    fn chart_for_leg(self, key: ChartKey, close: f64, history: CandleHistory) -> Option<Chart> {
        let interval = key.interval.ms();
        let bar = history.bars.last()?;
        if history.as_of_ms != self.cutoff
            || bar.time.as_millisecond() != self.cutoff - interval
            || bar.close != close
        {
            return None;
        }
        let mut chart = Chart::from_candle_history(key, history);
        chart.can_edit_drawings = false;
        chart.restore_review_viewport(self.cutoff - interval * 44, self.cutoff + interval * 3);
        chart.located_close_ms = Some(self.cutoff);
        Some(chart)
    }
}

pub(super) struct CloseRead {
    pair: ClosePair,
    request: Uuid,
    error: Option<String>,
}

pub(in crate::desktop) struct CloseView {
    pair: ClosePair,
    pub(in crate::desktop) companion: Entity<Chart>,
    pub(in crate::desktop) previous: Option<Box<HistoryChart>>,
    layout: WorkspaceLayout,
}

impl WatchPanel {
    fn pair_for_reply(&self, message: Uuid) -> Option<ClosePair> {
        let (_, snapshot) = self.last.as_ref()?;
        ClosePair::from_reply(
            snapshot
                .follow_ups
                .iter()
                .find(|reply| reply.message_ref == message)?,
        )
    }

    pub(super) fn close_chart_button(
        &self,
        reply: &FollowUp,
        index: usize,
        desktop: &Entity<Desktop>,
        p: &'static Palette,
    ) -> Option<Stateful<Div>> {
        let pair = ClosePair::from_reply(reply)?;
        let read = self.close_read.as_ref().filter(|read| read.pair == pair);
        let action = match read {
            Some(read) if read.error.is_some() => "retry",
            Some(_) => "loading",
            None => "charts",
        };
        let mut control = button(p, format!("watch-close-{action}-{}", pair.message), false)
            .h(px(24.))
            .px(px(5.))
            .text_size(px(12.))
            .text_color(rgb(p.accent));
        if let Some(read) = read {
            let Some(error) = &read.error else {
                return Some(control.child("读取双图…").cursor_default());
            };
            control = control
                .child("双图不可用 · 重试")
                .tooltip(Tooltip::text(error.clone()));
        } else {
            control = control.child("同刻双图");
        }
        let desktop = desktop.clone();
        Some(
            control
                .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                .on_click(move |_, window, cx| {
                    desktop.update(cx, |app, cx| {
                        app.open_watch_close_charts(index, pair.message, window, cx)
                    });
                }),
        )
    }
}

impl Desktop {
    fn open_watch_close_charts(
        &mut self,
        index: usize,
        message: Uuid,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        let session = &self.sessions[self.current];
        if index != self.current || !session.ready || self.trade_replay.is_some() {
            return;
        }
        let (Some((client, _)), Some(pair)) = (
            session.remote.clone(),
            session.watch.pair_for_reply(message),
        ) else {
            return;
        };
        self.close_watch_candles(cx);
        let request = Uuid::new_v4();
        let width = window.viewport_size().width;
        self.sessions[index].watch.close_read = Some(CloseRead {
            pair,
            request,
            error: None,
        });
        self.refresh_follow_up_rows(index, cx);
        cx.notify();

        let [first, second] = pair.legs;
        let first_read = cx.background_spawn({
            let client = client.clone();
            async move { pair.load_leg(&client, first) }
        });
        let second_read = cx.background_spawn(async move { pair.load_leg(&client, second) });
        cx.spawn(async move |this, cx| {
            let first = first_read.await;
            let second = second_read.await;
            let charts = first.and_then(|first| second.map(|second| (first, second)));
            let _ = this.update(cx, |app, cx| {
                let session = &app.sessions[index];
                if app.current != index
                    || !session.ready
                    || app.trade_replay.is_some()
                    || session.watch.pair_for_reply(message) != Some(pair)
                    || !session
                        .watch
                        .close_read
                        .as_ref()
                        .is_some_and(|read| read.request == request)
                {
                    return;
                }
                match charts {
                    Ok((first, second)) => {
                        app.show_watch_close_charts(pair, request, first, second, width, cx)
                    }
                    Err(error) => {
                        if let Some(read) = &mut app.sessions[index].watch.close_read {
                            read.error = Some(error);
                        }
                    }
                }
                app.refresh_follow_up_rows(index, cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn show_watch_close_charts(
        &mut self,
        pair: ClosePair,
        request: Uuid,
        first: Chart,
        second: Chart,
        width: Pixels,
        cx: &mut Context<Self>,
    ) {
        self.cancel_chart_interaction(cx);
        let chart = Self::create_chart(first, None, cx);
        let companion = Self::create_chart(second, None, cx);
        let layout = self.workspace.preferences();
        let session = &mut self.sessions[self.current];
        let previous = session.history_chart.take().map(Box::new);
        session.history_chart = Some(HistoryChart {
            watch_source: None,
            source: None,
            source_chart: None,
            message_event: None,
            link: None,
            live_key: None,
            request,
            mark: None,
            as_of_ms: pair.cutoff,
            window_cutoff_ms: pair.cutoff,
            retry: None,
            chart: Some(chart),
            error: None,
            watch_close: Some(CloseView {
                pair,
                companion,
                previous,
                layout,
            }),
        });
        session.watch.close_read = None;
        session.watch.open = false;
        self.workspace.show_history(width);
        self.mark_follow_up_read(self.current, Some(pair.message), cx);
    }

    pub(in crate::desktop) fn check_watch_candles_access(&mut self, cx: &mut Context<Self>) {
        let session = &mut self.sessions[self.current];
        if session
            .watch
            .close_read
            .as_ref()
            .is_some_and(|read| session.watch.pair_for_reply(read.pair.message) != Some(read.pair))
        {
            session.watch.close_read = None;
        }
        if session
            .history_chart
            .as_ref()
            .and_then(|snapshot| snapshot.watch_close.as_ref())
            .is_some_and(|view| session.watch.pair_for_reply(view.pair.message) != Some(view.pair))
        {
            self.close_watch_candles(cx);
        }
    }

    pub(in crate::desktop) fn close_watch_candles(&mut self, cx: &mut Context<Self>) -> bool {
        let session = &mut self.sessions[self.current];
        let pending = session.watch.close_read.take().is_some();
        if pending {
            self.refresh_follow_up_rows(self.current, cx);
        }
        let session = &mut self.sessions[self.current];
        let Some(view) = session
            .history_chart
            .as_mut()
            .and_then(|history| history.watch_close.take())
        else {
            return false;
        };
        session.history_chart = view.previous.map(|previous| *previous);
        self.workspace.restore_preferences(view.layout);
        cx.notify();
        true
    }

    pub(in crate::desktop) fn render_watch_close_charts(
        &self,
        view: &CloseView,
        width: Pixels,
        cx: &Context<Self>,
    ) -> Div {
        let p = Palette::get(cx);
        let primary = self.sessions[self.current]
            .visible_chart()
            .expect("verified Watch chart");
        let pair = view.pair;
        let time = Timestamp::from_millisecond(pair.cutoff).expect("verified Watch cutoff");
        let mut plots = div().flex().flex_1().min_h_0().min_w_0().gap(px(4.));
        if width < px(850.) {
            plots = plots.flex_col();
        }
        for entity in [primary, &view.companion] {
            let key = entity
                .read(cx)
                .market_key()
                .expect("verified Watch chart key");
            plots = plots.child(
                div()
                    .flex()
                    .flex_col()
                    .flex_1()
                    .min_w_0()
                    .min_h_0()
                    .overflow_hidden()
                    .border_1()
                    .border_color(rgb(p.border))
                    .child(
                        row()
                            .px(px(7.))
                            .h(px(25.))
                            .flex_shrink_0()
                            .text_size(px(12.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(format!(
                                "{} {}",
                                key.instrument.label(),
                                key.interval.label()
                            )),
                    )
                    .child(
                        div().relative().flex_1().min_h_0().overflow_hidden().child(
                            entity
                                .clone()
                                .cached(StyleRefinement::default().size_full()),
                        ),
                    ),
            );
        }
        div()
            .flex()
            .flex_col()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .gap(px(4.))
            .child(
                row()
                    .min_h(px(34.))
                    .flex_shrink_0()
                    .flex_wrap()
                    .gap(px(4.))
                    .px(px(4.))
                    .child(
                        div()
                            .text_size(px(12.))
                            .text_color(rgb(p.accent))
                            .child(format!("触发收盘 {} UTC", time.strftime("%Y-%m-%d %H:%M"))),
                    )
                    .child(div().flex_1())
                    .child(
                        button(p, "watch-close-return-chart", false)
                            .h(px(24.))
                            .px(px(5.))
                            .text_size(px(12.))
                            .child("返回图表")
                            .on_click(cx.listener(|app, _, _, cx| app.restore_chart(cx))),
                    )
                    .child(
                        button(p, "watch-close-return-source", false)
                            .h(px(24.))
                            .px(px(5.))
                            .text_size(px(12.))
                            .child("返回原文")
                            .on_click(cx.listener(move |app, _, window, cx| {
                                app.open_dialogue_source(
                                    app.current,
                                    pair.source,
                                    None,
                                    window,
                                    cx,
                                );
                            })),
                    ),
            )
            .child(plots)
    }
}

#[cfg(test)]
mod tests {
    use super::ClosePair;
    use crate::api::Interval;
    use serde_json::json;
    use uuid::Uuid;

    #[test]
    fn opens_only_a_published_trigger_with_two_verified_closes() {
        let leg = |interval| {
            json!({ "instrument": "BTC", "interval": interval, "close": "101.0",
            "close_time_ms": 7_200_000, "venue": "hyperliquid", "network": "MAINNET", "basis": "perpetual_trade_ohlcv" })
        };
        let fixture = json!({ "input_ref": Uuid::new_v4(), "message_ref": Uuid::new_v4(), "seq": 2,
            "received_at_ms": 7_200_000, "queued_at_ms": 7_200_000, "semantic_status": "processed", "delivery": "sent", "text": "",
            "event": { "kind": "market_observation", "slot_ms": 7_200_000, "sources": [{ "event_ref": Uuid::new_v4(), "seq": 1 }],
                "checks": [{ "watch_ref": Uuid::new_v4(), "record_ref": Uuid::new_v4(), "disposition": "triggered",
                    "sample": { "kind": "cross_interval_close", "status": "current", "instrument": "BTC",
                        "source_time_ms": 7_200_000, "legs": [leg("1h"), leg("15m")] } }] } });
        let parse = |value| ClosePair::from_reply(&serde_json::from_value(value).unwrap());
        let pair = parse(fixture.clone()).expect("verified trigger");
        let mut without_slot = fixture.clone();
        without_slot["event"]
            .as_object_mut()
            .unwrap()
            .remove("slot_ms");
        assert!(parse(without_slot) == Some(pair));
        assert_eq!(
            pair.legs.map(|(key, _)| key.interval),
            [Interval::H1, Interval::M15]
        );
        for (path, value) in [
            ("/delivery", json!("pending")),
            ("/event/sources", json!([])),
            ("/event/slot_ms", json!(3_600_000)),
            ("/event/checks/0/disposition", json!("not_matched")),
            ("/event/checks/0/record_ref", json!(null)),
            ("/event/checks/0/sample/status", json!("unknown")),
            ("/event/checks/0/sample/legs", json!([leg("1h")])),
            ("/event/checks/0/sample/legs/1/instrument", json!("ETH")),
            ("/event/checks/0/sample/legs/1/interval", json!("1h")),
            (
                "/event/checks/0/sample/legs/1/close_time_ms",
                json!(6_300_000),
            ),
            ("/event/checks/0/sample/legs/1/network", json!("TESTNET")),
        ] {
            let mut rejected = fixture.clone();
            *rejected.pointer_mut(path).unwrap() = value;
            assert!(parse(rejected).is_none(), "must reject {path}");
        }
    }
}
