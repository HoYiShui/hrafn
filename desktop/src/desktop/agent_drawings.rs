use super::{layout::*, *};
use crate::{api::ChartDrawing, chart::AgentMark};
use ely_core::primitives::Tooltip;
use gpui::prelude::FluentBuilder;
use std::collections::HashSet;

pub(super) struct SourcedDrawing {
    pub snapshot: ChartDrawing,
    pub seq: i64,
    pub event: Uuid,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct DrawingKey {
    interval: Interval,
    id: Uuid,
    revision: u64,
    event: Uuid,
}

impl SourcedDrawing {
    fn key(&self) -> DrawingKey {
        DrawingKey {
            interval: self.snapshot.interval,
            id: self.snapshot.drawing_ref,
            revision: self.snapshot.revision,
            event: self.event,
        }
    }
}

#[derive(Default)]
pub(super) struct AgentLayer {
    hidden: HashSet<Interval>,
    selected: Option<DrawingKey>,
    reveal: Option<DrawingKey>,
}

impl AgentLayer {
    pub fn cancel_reveal(&mut self) {
        self.reveal = None;
    }

    pub fn clear_source(&mut self) {
        self.selected = None;
        self.cancel_reveal();
    }
}

impl Session {
    fn agent_chart(&self) -> Option<&Entity<Chart>> {
        if self.ready && self.history_chart.is_none() {
            self.visible_chart()
        } else {
            None
        }
    }

    fn get_agent_drawing(&self, key: DrawingKey) -> Option<&SourcedDrawing> {
        self.ready
            .then(|| {
                self.conversation
                    .chart_drawings()
                    .find(|draw| draw.key() == key)
            })
            .flatten()
    }

    fn get_chart_drawing(&self, key: DrawingKey, cx: &App) -> Option<&SourcedDrawing> {
        let chart = self.agent_chart()?.read(cx);
        if chart.interval_ms != key.interval.ms() || self.agent_layer.hidden.contains(&key.interval)
        {
            return None;
        }
        self.get_agent_drawing(key)
    }
}

impl Desktop {
    pub(super) fn refresh_agent_layer(&mut self, cx: &mut Context<Self>) {
        let s = &mut self.sessions[self.current];
        if s.agent_layer
            .selected
            .is_some_and(|key| s.get_agent_drawing(key).is_none())
        {
            s.agent_layer.clear_source();
        }
        let Some(chart) = s.visible_chart().cloned() else {
            return;
        };
        let c = chart.read(cx);
        let Some(interval) = Interval::from_ms(c.interval_ms) else {
            return;
        };
        let active = s.agent_chart().is_some();
        let visible = active && !s.agent_layer.hidden.contains(&interval);
        let mut marks = Vec::new();
        let mut reveal = None;
        if visible {
            for drawing in s.conversation.chart_drawings() {
                if drawing.snapshot.interval != interval {
                    continue;
                }
                let key = drawing.key();
                if s.agent_layer.reveal == Some(key) {
                    reveal = Some(drawing.snapshot.annotation);
                }
                marks.push(AgentMark {
                    drawing_ref: key.id,
                    revision: key.revision,
                    annotation: drawing.snapshot.annotation,
                    selected: s.agent_layer.selected == Some(key),
                });
            }
            marks.sort_unstable_by_key(|mark| mark.drawing_ref);
        }
        if reveal.is_some() || !s.market_loading {
            s.agent_layer.cancel_reveal();
        }
        if marks != c.agent_marks || reveal.is_some() {
            chart.update(cx, |c, cx| {
                c.agent_marks = marks;
                if let Some(mark) = reveal {
                    c.reveal_annotation(mark);
                }
                cx.notify();
            });
        }
    }

    pub(super) fn select_agent_mark(
        &mut self,
        chart: &Entity<Chart>,
        id: Uuid,
        revision: u64,
        cx: &mut Context<Self>,
    ) {
        let s = &mut self.sessions[self.current];
        if s.agent_chart() != Some(chart) {
            return;
        }
        let interval = chart.read(cx).interval_ms;
        let clicked = s
            .conversation
            .chart_drawings()
            .find(|draw| {
                draw.snapshot.interval.ms() == interval
                    && draw.snapshot.drawing_ref == id
                    && draw.snapshot.revision == revision
                    && !s.agent_layer.hidden.contains(&draw.snapshot.interval)
            })
            .map(SourcedDrawing::key);
        if let Some(key) = clicked {
            s.agent_layer.selected = (s.agent_layer.selected != clicked).then_some(key);
            cx.notify();
        }
    }

    fn reveal_agent_drawing(
        &mut self,
        index: usize,
        key: DrawingKey,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        if self.current != index || self.sessions[index].get_agent_drawing(key).is_none() {
            return;
        }
        self.workspace.show_history(window.viewport_size().width);
        let s = &mut self.sessions[index];
        s.history_chart = None;
        s.agent_layer.hidden.remove(&key.interval);
        s.agent_layer.selected = Some(key);
        s.agent_layer.reveal = Some(key);
        if s.market_loading
            || s.agent_chart()
                .is_none_or(|c| c.read(cx).interval_ms != key.interval.ms())
        {
            self.switch_interval(key.interval, cx);
        }
        cx.notify();
    }

    fn reveal_agent_source(
        &mut self,
        index: usize,
        key: DrawingKey,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.current != index {
            return;
        }
        let s = &self.sessions[index];
        let Some(row) = s
            .get_chart_drawing(key, cx)
            .and_then(|draw| s.conversation.source_row(draw))
        else {
            return;
        };
        self.workspace.return_to_chat(window.viewport_size().width);
        let scroll = &s.conversation.scroll;
        scroll.set_follow_mode(FollowMode::Normal);
        scroll.scroll_to(ListOffset {
            item_ix: row,
            offset_in_item: px(0.),
        });
        window.focus(&self.focus, cx);
        self.invalidate_timeline(index, cx);
        cx.notify();
    }

    fn adopt_agent_drawing(&mut self, index: usize, key: DrawingKey, cx: &mut Context<Self>) {
        if self.current != index {
            return;
        }
        let s = &self.sessions[index];
        let Some(draw) = s.get_chart_drawing(key, cx) else {
            return;
        };
        let Some(chart) = s.chart.as_ref().filter(|chart| {
            s.continuity.can_edit() && chart.read(cx).drawings.attached.len() < MAX_ATTACHED
        }) else {
            return;
        };
        let mark = draw.snapshot.annotation;
        chart.clone().update(cx, |c, cx| {
            c.reveal_annotation(mark);
            c.drawings.add(mark);
            cx.notify();
        });
        self.sessions[index].agent_layer.selected = None;
        self.sync_draft(index, cx);
        cx.notify();
    }

    pub(super) fn chart_drawing_links(
        &self,
        index: usize,
        event: Uuid,
        desktop: &Entity<Self>,
    ) -> impl Iterator<Item = Stateful<Div>> {
        let mut drawings: Vec<_> = self.sessions[index]
            .conversation
            .chart_drawings()
            .filter(|draw| draw.event == event)
            .collect();
        drawings
            .sort_unstable_by_key(|draw| (draw.snapshot.interval.ms(), draw.snapshot.drawing_ref));
        drawings.into_iter().map(move |draw| {
            let desktop = desktop.clone();
            let key = draw.key();
            let label = draw.snapshot.label.clone();
            button(format!("agent-locate-{}", key.id), false)
                .w_full()
                .min_w_0()
                .h(px(30.))
                .justify_start()
                .text_color(rgb(ACCENT))
                .tooltip(Tooltip::text("在图表中定位并查看完整理由"))
                .child(
                    div()
                        .flex_shrink_0()
                        .child(format!("Agent · {}", key.interval.label())),
                )
                .child(div().min_w_0().flex_1().truncate().child(label))
                .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                .on_click(move |_, window, cx| {
                    desktop.update(cx, |app, cx| {
                        app.reveal_agent_drawing(index, key, window, cx)
                    });
                })
        })
    }

    pub(super) fn agent_layer_panel(&self, cx: &Context<Self>) -> Option<Div> {
        let index = self.current;
        let s = &self.sessions[index];
        let interval = Interval::from_ms(s.agent_chart()?.read(cx).interval_ms)?;
        let count = s
            .conversation
            .chart_drawings()
            .filter(|draw| draw.snapshot.interval == interval)
            .count();
        if count == 0 {
            return None;
        }
        let visible = !s.agent_layer.hidden.contains(&interval);
        let selected = s
            .agent_layer
            .selected
            .and_then(|key| s.get_chart_drawing(key, cx));
        Some(
            div()
                .absolute()
                .top(px(44.))
                .right(px(6.))
                .max_w_full()
                .flex()
                .flex_col()
                .items_end()
                .gap(px(4.))
                .child(
                    button("agent-layer-toggle", visible)
                        .h(px(24.))
                        .px(px(7.))
                        .border_1()
                        .border_color(rgb(LINE))
                        .bg(rgb(if visible { 0xf5edff } else { WHITE }))
                        .tooltip(Tooltip::text(if visible {
                            "隐藏 Agent 图层"
                        } else {
                            "显示 Agent 图层"
                        }))
                        .child(if visible {
                            format!("Agent · {count}")
                        } else {
                            "Agent 已隐藏".into()
                        })
                        .on_click(cx.listener(move |app, _, _, cx| {
                            if app.current != index {
                                return;
                            }
                            let layer = &mut app.sessions[index].agent_layer;
                            if !layer.hidden.remove(&interval) {
                                layer.hidden.insert(interval);
                                layer.clear_source();
                            }
                            cx.notify();
                        })),
                )
                .when_some(selected, |panel, draw| {
                    let key = draw.key();
                    let can_adopt = s.continuity.can_edit()
                        && s.chart.as_ref().is_some_and(|chart| {
                            chart.read(cx).drawings.attached.len() < MAX_ATTACHED
                        });
                    panel.child(
                        div()
                            .w(px(240.))
                            .max_w_full()
                            .p(px(9.))
                            .rounded(px(8.))
                            .border_1()
                            .border_color(rgb(LINE))
                            .bg(rgb(WHITE))
                            .shadow_sm()
                            .flex()
                            .flex_col()
                            .gap(px(5.))
                            .child(
                                div()
                                    .text_size(px(12.))
                                    .text_color(rgb(MUTED))
                                    .child(format!(
                                        "Agent · {} · 消息 #{}",
                                        key.interval.label(),
                                        draw.seq
                                    )),
                            )
                            .child(
                                div()
                                    .id("agent-reason")
                                    .w_full()
                                    .min_w_0()
                                    .max_h(px(144.))
                                    .overflow_y_scroll()
                                    .whitespace_normal()
                                    .text_size(px(13.))
                                    .line_height(px(19.))
                                    .child(StyledText::new(draw.snapshot.label.clone())),
                            )
                            .child(
                                row()
                                    .gap(px(4.))
                                    .flex_wrap()
                                    .child(
                                        button("agent-source", false)
                                            .h(px(26.))
                                            .child("查看原消息")
                                            .on_click(cx.listener(move |app, _, window, cx| {
                                                app.reveal_agent_source(index, key, window, cx);
                                            })),
                                    )
                                    .when(can_adopt, |r| {
                                        r.child(
                                            button("agent-adopt", true)
                                                .h(px(26.))
                                                .child("采纳到草稿")
                                                .on_click(cx.listener(move |app, _, _, cx| {
                                                    app.adopt_agent_drawing(index, key, cx);
                                                })),
                                        )
                                    }),
                            ),
                    )
                }),
        )
    }
}
