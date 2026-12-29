mod predictions;
use super::*;
use crate::api::studies::samples::Series;
use ely_core::primitives::FocusScope;
use jiff::Timestamp;

pub(super) struct Replay {
    predictions: predictions::Predictions,
    port: u16,
    session: Uuid,
    task: Uuid,
    revision: u64,
    request: Uuid,
    series: Vec<Series>,
    coin: usize,
    rank: usize,
    chart: Option<Entity<Chart>>,
    message: &'static str,
}

impl Replay {
    pub(super) fn matches(&self, study: &Study) -> bool {
        study.task_ref == self.task
            && study.revision == self.revision
            && study.status == Status::Completed
    }

    fn show_sample(&mut self, coin: usize, rank: usize, reveal: bool, cx: &mut Context<Desktop>) {
        if !self.can_leave() {
            return;
        }
        let Some(series) = self.series.get(coin) else {
            return;
        };
        let Some(sample) = series.samples.get(rank) else {
            return;
        };
        let cutoff = sample.end_ms + if reveal { 7 * 86_400_000 } else { 0 };
        let end = series
            .bars
            .partition_point(|b| b.time.as_millisecond() < cutoff);
        // Never reuse a revealed viewport, price scale, indicator cache or live overlay.
        let mut chart = Chart::new_market_chart(series.key, series.bars[..end].to_vec(), cutoff);
        chart.replaying = true;
        chart.can_edit_drawings = false;
        chart.show_volume = true;
        chart.show_ema = false;
        chart.sample_window = Some((sample.start_ms, sample.end_ms));
        self.coin = coin;
        self.rank = rank;
        if self.load_predictions().is_err() {
            self.chart = None;
            self.message = "无法读取本地预判记录，请返回后重试。";
            cx.notify();
            return;
        }
        self.chart = Some(cx.new(|_| chart));
        cx.notify();
    }
}

impl Desktop {
    pub(super) fn start_sample_replay(
        &mut self,
        index: usize,
        task: Uuid,
        revision: u64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some((client, session)) = self.study_remote(index).cloned() else {
            return;
        };
        let state = &mut self.sessions[index].studies;
        let request = Uuid::new_v4();
        let replay = Replay {
            predictions: Default::default(),
            port: client.port,
            session,
            task,
            revision,
            request,
            series: vec![],
            coin: 0,
            rank: 0,
            chart: None,
            message: "正在读取研究样本…",
        };
        let Some(study) = state.items.iter().find(|s| replay.matches(s)).cloned() else {
            return;
        };
        state.replay_return_focus = window.focused(cx);
        state.replay = Some(replay);
        window.focus(&self.focus, cx);
        cx.notify();
        let load = cx.background_spawn(async move { client.get_study_samples(session, &study) });
        cx.spawn(async move |this, cx| {
            let result = load.await;
            let _ = this.update(cx, |app, cx| {
                let Some(replay) = app.sessions[app.current]
                    .studies
                    .replay
                    .as_mut()
                    .filter(|r| r.request == request)
                else {
                    return;
                };
                match result {
                    Ok(series) => {
                        replay.series = series;
                        replay.show_sample(0, 0, false, cx);
                    }
                    Err(_) => {
                        replay.message = "无法读取此版本的完整样本，请返回研究后重试。";
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    fn exit_sample_replay(&mut self, cx: &mut Context<Self>) {
        if self.sessions[self.current].studies.replay.take().is_some() {
            cx.notify();
        }
    }

    pub(in crate::desktop) fn sample_replay_chart(&self) -> Option<&Entity<Chart>> {
        self.sessions[self.current]
            .studies
            .replay
            .as_ref()?
            .chart
            .as_ref()
    }

    pub(in crate::desktop) fn render_sample_replay(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let studies = &self.sessions[self.current].studies;
        let Some(replay) = studies.replay.as_ref() else {
            // The list poll can also close the replay when its source is withdrawn.
            if let Some(focus) = self.sessions[self.current]
                .studies
                .replay_return_focus
                .take()
            {
                window.focus(&focus, cx);
            }
            return None;
        };
        let p = Palette::get(cx);
        let mut body = div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(p.background))
            .font_family("Geist")
            .text_size(px(14.))
            .line_height(px(20.))
            .text_color(rgb(p.text))
            .child(
                row()
                    .h(px(56.))
                    .flex_shrink_0()
                    .pl(px(96.))
                    .pr(px(16.))
                    .child(
                        div()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_size(px(18.))
                            .line_height(px(24.))
                            .child("相似样本回放"),
                    )
                    .child(div().flex_1())
                    .child(
                        button(p, "study-back", false)
                            .child("返回研究")
                            .on_click(cx.listener(|app, _, _, cx| app.exit_sample_replay(cx))),
                    ),
            );
        if let Some(chart) = self.sample_replay_chart() {
            let series = &replay.series[replay.coin];
            let sample = &series.samples[replay.rank];
            let revealed = chart.read(cx).as_of_ms > sample.end_ms;
            let select = |coin, rank, reveal| {
                cx.listener(move |app, _: &ClickEvent, _, cx| {
                    if let Some(r) = &mut app.sessions[app.current].studies.replay {
                        r.show_sample(coin, rank, reveal, cx);
                    }
                })
            };
            let mut choices = row().flex_wrap().gap(px(4.)).px(px(16.)).py(px(8.));
            for (coin, s) in replay.series.iter().enumerate() {
                let name = s.key.instrument.label();
                choices = choices.child(
                    button(p, format!("study-coin-{name}"), coin == replay.coin)
                        .child(name)
                        .on_click(select(coin, replay.rank.min(s.samples.len() - 1), false)),
                );
            }
            choices = choices.child(
                div()
                    .mx(px(8.))
                    .text_color(rgb(p.muted))
                    .child("相似度排名"),
            );
            for rank in 0..series.samples.len() {
                choices = choices.child(
                    button(p, format!("study-rank-{}", rank + 1), rank == replay.rank)
                        .w(px(32.))
                        .justify_center()
                        .child((rank + 1).to_string())
                        .on_click(select(replay.coin, rank, false)),
                );
            }
            let end = Timestamp::from_millisecond(sample.end_ms)
                .unwrap()
                .strftime("%Y-%m-%d %H:%M");
            let mut info = row()
                .flex_wrap()
                .gap(px(12.))
                .px(px(16.))
                .py(px(8.))
                .child(div().font_weight(FontWeight::SEMIBOLD).child(format!(
                    "{} · {} · 第 {} 名",
                    series.key.instrument.label(),
                    series.key.interval.label(),
                    replay.rank + 1
                )))
                .child(format!("形态末收  {end} UTC  ·  {}", sample.close))
                .child(div().flex_1());
            if revealed {
                info = info
                    .child(format!(
                        "24 小时  {}  ({}%)",
                        sample.close_24h, sample.return_24h_pct
                    ))
                    .child(format!(
                        "7 天  {}  ({}%)",
                        sample.close_7d, sample.return_7d_pct
                    ));
            } else {
                info = info.child(div().text_color(rgb(p.muted)).child("后续 7 天已隐藏"));
            }
            body = body
                .child(choices)
                .child(info)
                .child(self.prediction_row(replay, revealed, cx))
                .child(div().flex_1().min_h_0().child(chart.clone()));
        } else {
            body = body.child(div().m(px(24.)).child(replay.message));
        }
        Some(
            div()
                .size_full()
                .on_key_down(cx.listener(|app, e: &KeyDownEvent, _, cx| {
                    if e.keystroke.key == "escape" {
                        app.exit_sample_replay(cx);
                        cx.stop_propagation();
                    }
                }))
                .child(FocusScope::new(&self.focus).root().size_full().child(body))
                .into_any_element(),
        )
    }
}
