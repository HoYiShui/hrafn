use super::{
    layout::{button, row},
    *,
};
use crate::api::{
    CandlePage, DialogueSource,
    decision_review::{Entry, ItemRefs, OrderRefs, Query, Snapshot},
};
use ely_core::primitives::FocusScope;
use gpui::prelude::FluentBuilder;
use jiff::Timestamp;
use std::time::{Duration, Instant};

mod decision_chart;
mod items;
mod orders;
use decision_chart::{ChartEvidence, DecisionChart};

const REVIEW_ACCESS_INTERVAL: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct ReviewLink {
    session: Uuid,
    episode: Uuid,
    cutoff: i64,
}

impl ReviewLink {
    pub(super) fn parse(url: &str) -> Option<Self> {
        fn id(raw: &str) -> Option<Uuid> {
            let parsed = Uuid::parse_str(raw).ok()?;
            (raw.len() == 36 && !parsed.is_nil()).then_some(parsed)
        }
        // Some Markdown replies place a zero-width non-joiner before the local path.
        let path = url.strip_prefix('\u{200c}').unwrap_or(url);
        let (session, params) = path.strip_prefix("/v1/sessions/")?.split_once("/review?")?;
        let (mut episode, mut cutoff) = (None, None);
        for param in params.split('&') {
            match param.split_once('=')? {
                ("episode_ref", value) if episode.is_none() => episode = Some(id(value)?),
                ("as_of_ms", value)
                    if cutoff.is_none() && value.as_bytes().iter().all(u8::is_ascii_digit) =>
                {
                    let at = value.parse::<i64>().ok()?;
                    Timestamp::from_millisecond(at).ok()?;
                    cutoff = Some(at);
                }
                _ => return None,
            }
        }
        Some(Self {
            session: id(session)?,
            episode: episode?,
            cutoff: cutoff?,
        })
    }
}

#[cfg(test)]
mod review_link_tests {
    use super::{ReviewLink, Uuid};

    #[test]
    fn only_local_episode_snapshots_are_review_links() {
        let session = Uuid::new_v4();
        let episode = Uuid::new_v4();
        let base = format!("/v1/sessions/{session}/review");
        let url = format!("{base}?as_of_ms=120&episode_ref={episode}");
        let parsed = Some(ReviewLink {
            session,
            episode,
            cutoff: 120,
        });
        assert_eq!(ReviewLink::parse(&url), parsed);
        assert_eq!(ReviewLink::parse(&format!("\u{200c}{url}")), parsed);
        assert_eq!(
            ReviewLink::parse(&format!("{base}?episode_ref={episode}&as_of_ms=120")),
            parsed
        );
        for invalid in [
            format!("{url}&as_of_ms=140"),
            format!("{url}#"),
            format!("https://example.org{url}"),
            format!("{base}?as_of_ms=140"),
            format!("{url}&extra=1"),
            url.replace("120&", "-120&"),
            url.replace(&session.to_string(), &Uuid::nil().to_string()),
        ] {
            assert_eq!(ReviewLink::parse(&invalid), None);
        }
    }
}

pub(super) struct Review {
    session: Uuid,
    return_to: Option<usize>,
    access: u64,
    request: Uuid,
    query: Query,
    masked: bool,
    target: Target,
    pane: Pane,
    next_access_check: Option<Instant>,
    state: State,
}

#[derive(Clone, Copy, Default)]
enum Pane {
    #[default]
    Timeline,
    Orders(OrderPane),
}

#[derive(Clone, Copy)]
enum OrderPane {
    Groups(Option<(Uuid, Uuid)>),
    Item(ItemRefs),
    Legacy(Option<OrderRefs>),
}

impl OrderPane {
    fn back(self) -> Option<Self> {
        match self {
            Self::Groups(_) => None,
            Self::Item(refs) => Some(Self::Groups(Some(refs.group_key()))),
            Self::Legacy(_) => Some(Self::Groups(None)),
        }
    }
}

enum State {
    Loading,
    Failed,
    Timeline(Snapshot),
    Source(Vec<Entry>),
    Chart(ChartKey, i64, Entity<Chart>),
    DecisionChart(ChartEvidence),
    Unavailable,
}

#[derive(Clone, Copy)]
enum Target {
    Timeline,
    LinkedTimeline,
    Source(Uuid),
    Chart(ChartKey, i64),
    DecisionChart(DecisionChart),
}

fn time(ms: i64) -> String {
    Timestamp::from_millisecond(ms)
        .map(|t| t.strftime("%Y-%m-%d %H:%M:%S%.3f").to_string())
        .unwrap_or_else(|_| ms.to_string())
}

impl Review {
    fn current(&self, session: &Session) -> bool {
        self.access == session.result_poll.access_generation
            && session
                .remote
                .as_ref()
                .is_some_and(|(_, id)| *id == self.session)
            && !session.is_personal()
    }

    fn schedule_access_check(&mut self) {
        self.next_access_check = ((matches!(self.pane, Pane::Orders(_))
            || self.query.episode.is_some())
            && matches!(self.state, State::Timeline(_)))
        .then(|| Instant::now() + REVIEW_ACCESS_INTERVAL);
    }
}

impl Desktop {
    window_replay_fixture!(
        inspect,
        pub(crate) fn inspect_decision_chart_for_replay(
            &self,
        ) -> Option<(serde_json::Value, Option<&Entity<Chart>>)> {
            let review = self.decision_review.as_ref()?;
            let State::DecisionChart(evidence) = &review.state else {
                return None;
            };
            Some((
                evidence.inspect_for_replay(review.masked),
                evidence.chart.as_ref(),
            ))
        }
    );

    pub(super) fn open_review_link(
        &mut self,
        link: ReviewLink,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let personal = self.current;
        if self.personal != Some(personal) {
            return;
        }
        let Some((client, _)) = &self.sessions[personal].remote else {
            return;
        };
        let Some(index) = self
            .sessions
            .iter()
            .position(|s| {
                s.remote.as_ref().is_some_and(|(other, id)| {
                    !other.personal && client.port == other.port && *id == link.session
                })
            })
            .filter(|&index| {
                !self.is_session_archived(index) && self.overview_sessions.contains(&link.session)
            })
        else {
            self.source.notice = Some("原复盘已归档或暂时无法访问");
            cx.notify();
            return;
        };
        self.select_session(index, window, cx);
        if self.current != index {
            return;
        }
        self.cancel_chart_interaction(cx);
        self.sessions[index].dock.tab = dock::Tab::Review;
        self.sessions[index].watch.open = false;
        self.workspace.show_history(window.viewport_size().width);
        window.focus(&self.focus, cx);
        self.load_review(
            Query {
                cutoff: link.cutoff,
                episode: Some(link.episode),
            },
            false,
            Target::LinkedTimeline,
            cx,
        );
        if let Some(review) = self.decision_review.as_mut() {
            review.return_to = Some(personal);
        }
    }

    window_replay_fixture!(
        inspect,
        pub(super) fn inspect_episode_for_replay(&self) -> Option<Uuid> {
            let review = self.decision_review.as_ref()?;
            let State::Timeline(page) = &review.state else {
                return None;
            };
            review
                .query
                .episode
                .filter(|id| page.episodes.len() == 1 && page.episodes[0].episode_ref == *id)
        }
    );

    pub(super) fn open_workspace_review(&mut self, session: Uuid, query: Query, page: Snapshot) {
        self.decision_review = Some(Review {
            return_to: None,
            session,
            access: self.sessions[self.current].result_poll.access_generation,
            request: Uuid::new_v4(),
            query,
            masked: false,
            target: Target::Timeline,
            pane: Pane::Timeline,
            next_access_check: Some(Instant::now() + REVIEW_ACCESS_INTERVAL),
            state: State::Timeline(page),
        });
    }

    pub(super) fn open_decision_review(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.cancel_chart_interaction(cx);
        if !self.is_opening_workspace_dock() {
            window.focus(&self.focus, cx);
        }
        self.load_review(
            Query {
                cutoff: Timestamp::now().as_millisecond(),
                episode: None,
            },
            false,
            Target::Timeline,
            cx,
        );
    }

    fn load_review(&mut self, query: Query, masked: bool, target: Target, cx: &mut Context<Self>) {
        let session = &self.sessions[self.current];
        let Some((client, id)) = session.remote.clone() else {
            return;
        };
        if session.is_personal() {
            return;
        }
        let request = Uuid::new_v4();
        let previous = self.decision_review.as_ref().filter(|r| r.session == id);
        // Drop every old row, including derived comparisons and source details, before I/O.
        self.decision_review = Some(Review {
            return_to: previous.and_then(|r| r.return_to),
            session: id,
            access: session.result_poll.access_generation,
            request,
            query,
            masked,
            target,
            pane: previous.map(|r| r.pane).unwrap_or_default(),
            next_access_check: None,
            state: State::Loading,
        });
        cx.notify();
        let task = cx.background_spawn(async move {
            let bars = match target {
                Target::Chart(key, at) => CandlePage::before(key.interval, at)
                    .filter(|page| page.limit(key.interval) > 0)
                    .and_then(|page| client.get_candle_page(key, page).ok()),
                Target::DecisionChart(chart) => {
                    Some(chart.read_bars(&client, query.cutoff, masked))
                }
                _ => None,
            };
            // Recheck access after the market read. An episode may not yet exist at approval.
            let scope = match target {
                Target::DecisionChart(chart) => Query {
                    episode: None,
                    cutoff: if masked {
                        chart.approved_at
                    } else {
                        query.cutoff
                    },
                },
                Target::Source(_) => Query {
                    episode: None,
                    ..query
                },
                _ => query,
            };
            (client.get_decision_review(id, scope), bars)
        });
        cx.spawn(async move |this, cx| {
            let (result, bars) = task.await;
            let _ = this.update(cx, |app, cx| {
                let Some(review) = &mut app.decision_review else {
                    return;
                };
                if review.request != request || !review.current(&app.sessions[app.current]) {
                    return;
                }
                if let (Ok(page), Target::LinkedTimeline) = (&result, target)
                    && let Some(fill) = page
                        .timeline
                        .iter()
                        .filter(|row| row.kind == "fill")
                        .min_by_key(|row| row.at_ms)
                    && let Some(chart) = DecisionChart::from_fill(page, fill)
                {
                    app.load_review(query, true, Target::DecisionChart(chart), cx);
                    return;
                }
                review.state = match (result, target) {
                    (Err(_), _) => State::Failed,
                    (Ok(page), Target::Timeline | Target::LinkedTimeline) => State::Timeline(page),
                    (Ok(page), Target::DecisionChart(chart)) => chart
                        .restore(&page, bars.unwrap_or_default(), masked, cx)
                        .map_or(State::Unavailable, State::DecisionChart),
                    (Ok(page), Target::Source(event)) => State::Source(
                        page.timeline
                            .into_iter()
                            .filter(|e| e.kind == "discussion" && e.refs.event_ref == Some(event))
                            .collect(),
                    ),
                    (Ok(page), Target::Chart(key, at)) => {
                        if let Some(bars) = bars.filter(|b| !b.is_empty())
                            && page
                                .timeline
                                .iter()
                                .any(|e| e.at_ms == at && e.instrument() == Some(key.instrument))
                        {
                            let mut chart = Chart::new_market_chart(key, bars, at);
                            chart.reset();
                            chart.replaying = true;
                            State::Chart(key, at, cx.new(|_| chart))
                        } else {
                            State::Unavailable
                        }
                    }
                };
                review.schedule_access_check();
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn poll_review_access(&mut self, cx: &mut Context<Self>) {
        let session = &self.sessions[self.current];
        let Some(review) = self.decision_review.as_mut().filter(|review| {
            review.current(session)
                && review
                    .next_access_check
                    .is_some_and(|at| at <= Instant::now())
        }) else {
            return;
        };
        let Some((client, id)) = session.remote.clone() else {
            return;
        };
        review.next_access_check = None;
        let (request, query) = (review.request, review.query);
        let task = cx.background_spawn(async move { client.get_decision_review(id, query) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |app, cx| {
                let Some(review) = app.decision_review.as_mut().filter(|review| {
                    review.request == request && review.current(&app.sessions[app.current])
                }) else {
                    return;
                };
                // A session may remain readable after its account evidence is withdrawn.
                // Even a successful response replaces the previous evidence at this cutoff.
                review.state = result.map_or(State::Failed, State::Timeline);
                review.schedule_access_check();
                cx.notify();
            });
        })
        .detach();
    }

    fn close_review(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.take_over_workspace(cx);
        self.sessions[self.current].dock.tab = dock::Tab::Chart;
        if let Some(index) = self.decision_review.take().and_then(|r| r.return_to)
            && self.personal == Some(index)
            && !self.is_session_archived(index)
        {
            self.select_session(index, window, cx);
            self.workspace.return_to_chat(window.viewport_size().width);
        }
        window.focus(&self.focus, cx);
        cx.notify();
    }

    fn select_order_pane(&mut self, pane: OrderPane, cx: &mut Context<Self>) {
        if let Some(review) = self.decision_review.as_mut() {
            review.pane = Pane::Orders(pane);
            cx.notify();
        }
    }

    pub(super) fn render_decision_review(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let review = self.decision_review.as_mut()?;
        if !review.current(&self.sessions[self.current]) {
            review.state = State::Failed;
            review.next_access_check = None;
        }
        let p = Palette::get(cx);
        let query = review.query;
        let masked = review.masked;
        let target = review.target;
        let decision_chart = match target {
            Target::DecisionChart(chart) => Some(chart),
            _ => None,
        };
        let shown_cutoff = decision_chart
            .filter(|_| masked)
            .map_or(query.cutoff, |chart| chart.approved_at);
        let back_to_orders = match (&review.state, review.pane) {
            (State::Timeline(page), Pane::Orders(pane)) if page.order_item_reviews.is_some() => {
                pane.back()
            }
            _ => None,
        };
        let header = row()
            .flex_shrink_0()
            .min_h(px(56.))
            .flex_wrap()
            .pl(px(92.))
            .pr(px(16.))
            .py(px(8.))
            .gap(px(8.))
            .border_b_1()
            .border_color(rgb(p.border))
            .child(
                div()
                    .text_size(px(18.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(if decision_chart.is_some() {
                        "原图复盘"
                    } else {
                        "决策时间线"
                    }),
            )
            .child(
                div()
                    .text_sm()
                    .text_color(rgb(if masked { p.accent } else { p.muted }))
                    .child(format!(
                        "{} · {} UTC",
                        match (decision_chart.is_some(), masked) {
                            (true, true) => "盲判 · 批准时间",
                            (false, true) => "未来已遮住",
                            (_, false) => "截至",
                        },
                        time(shown_cutoff)
                    )),
            )
            .child(div().flex_1())
            .when_some(back_to_orders, |bar, pane| {
                bar.child(
                    button(p, "review-item-back", false)
                        .child("返回订单对照")
                        .on_click(
                            cx.listener(move |app, _, _, cx| app.select_order_pane(pane, cx)),
                        ),
                )
            })
            .when(
                if decision_chart.is_some() {
                    masked && matches!(review.state, State::DecisionChart(_))
                } else {
                    masked || matches!(review.state, State::Timeline(_) | State::Failed)
                },
                |bar| {
                    bar.child(
                        button(p, "review-reveal", masked)
                            .child(if masked { "揭晓后续" } else { "刷新" })
                            .on_click(cx.listener(move |app, _, _, cx| {
                                if decision_chart.is_some() {
                                    app.load_review(query, false, target, cx);
                                } else {
                                    app.load_review(
                                        Query {
                                            cutoff: Timestamp::now().as_millisecond(),
                                            ..query
                                        },
                                        false,
                                        Target::Timeline,
                                        cx,
                                    );
                                }
                            })),
                    )
                },
            )
            .child(
                button(p, "review-exit", false)
                    .child(if review.return_to.is_some() {
                        "返回对话"
                    } else {
                        "退出复盘"
                    })
                    .on_click(cx.listener(|app, _, window, cx| app.close_review(window, cx))),
            );
        let mut body = div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(p.background))
            .font_family("Geist")
            .text_color(rgb(p.text))
            .text_sm()
            .child(header);
        if !(matches!(review.state, State::Timeline(_) | State::Loading)
            || masked && decision_chart.is_some())
        {
            body = body.child(
                row().px(px(24.)).py(px(8.)).child(
                    button(p, "review-back", false)
                        .child(if matches!(review.pane, Pane::Orders(OrderPane::Item(_))) {
                            "返回订单详情"
                        } else {
                            "返回时间线"
                        })
                        .on_click(cx.listener(move |app, _, _, cx| {
                            app.load_review(query, masked, Target::Timeline, cx)
                        })),
                ),
            );
        }
        let content_kind = match review.pane {
            Pane::Timeline => "timeline".to_owned(),
            Pane::Orders(OrderPane::Groups(_)) => "orders".to_owned(),
            Pane::Orders(OrderPane::Item(refs)) => refs.item_ref.to_string(),
            Pane::Orders(OrderPane::Legacy(_)) => "legacy".to_owned(),
        };
        let content = div()
            .id(format!("review-content-{}-{content_kind}", review.request))
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .px(px(24.))
            .py(px(12.));
        body = match &review.state {
            State::Loading => body.child(content.child("正在读取复盘…")),
            State::Failed => body.child(content.child("复盘不可用，请检查连接或访问权限。")),
            State::Unavailable => {
                body.child(content.child("此时没有可用的已收盘 K 线或来源已失效。"))
            }
            State::Source(entries) => body.child(
                content
                    .child("原消息 · 截止前的讨论")
                    .when(entries.is_empty(), |d| d.child("该消息当前不可读取"))
                    .children(entries.iter().map(|e| {
                        div()
                            .py(px(12.))
                            .child(format!("{} · {}", e.title(), time(e.known_at_ms)))
                            .child(div().child(e.text.clone()))
                    })),
            ),
            State::DecisionChart(evidence) => {
                body.child(decision_chart.unwrap().render(evidence, p))
            }
            State::Chart(key, at, chart) => body
                .child(div().px(px(32.)).child(format!(
                    "Hyperliquid {} 永续 · {} UTC 前已收盘的 {} K 线",
                    key.instrument.label(),
                    time(*at),
                    key.interval.label()
                )))
                .child(div().flex_1().min_h_0().child(chart.clone())),
            State::Timeline(page) => {
                let filters = row()
                    .gap(px(8.))
                    .flex_wrap()
                    .pb(px(12.))
                    .child(
                        button(p, "review-all", query.episode.is_none())
                            .child("全部轮次")
                            .on_click(cx.listener(move |app, _, _, cx| {
                                app.load_review(
                                    Query {
                                        episode: None,
                                        ..query
                                    },
                                    masked,
                                    Target::Timeline,
                                    cx,
                                )
                            })),
                    )
                    .children(page.episodes.iter().enumerate().map(|(i, round)| {
                        let id = round.episode_ref;
                        let version = round
                            .system_version
                            .as_ref()
                            .map(|v| format!(" · 系统 v{}", v.revision))
                            .unwrap_or_default();
                        let end = if round.finished_at_ms.is_some() {
                            "已结束"
                        } else {
                            "进行中"
                        };
                        button(p, format!("review-round-{i}"), query.episode == Some(id))
                            .child(format!("{} · {end}{version}", time(round.started_at_ms)))
                            .on_click(cx.listener(move |app, _, _, cx| {
                                app.load_review(
                                    Query {
                                        episode: Some(id),
                                        ..query
                                    },
                                    masked,
                                    Target::Timeline,
                                    cx,
                                )
                            }))
                    }));
                let ordering = matches!(review.pane, Pane::Orders(_));
                let content = content.child(filters).when(
                    page.order_item_reviews.is_some() || page.order_reviews.is_some() || ordering,
                    |d| {
                        d.child(
                            row().gap(px(8.)).flex_wrap().pb(px(12.)).children(
                                [
                                    ("review-pane-timeline", "时间线", Pane::Timeline, !ordering),
                                    (
                                        "review-pane-orders",
                                        "订单对照",
                                        Pane::Orders(OrderPane::Groups(None)),
                                        ordering,
                                    ),
                                ]
                                .map(
                                    |(id, label, pane, selected)| {
                                        button(p, id, selected).child(label).on_click(cx.listener(
                                            move |app, _, _, cx| {
                                                if selected {
                                                    return;
                                                }
                                                if let Some(review) = app.decision_review.as_mut() {
                                                    review.pane = pane;
                                                }
                                                app.load_review(
                                                    query,
                                                    masked,
                                                    Target::Timeline,
                                                    cx,
                                                );
                                            },
                                        ))
                                    },
                                ),
                            ),
                        )
                    },
                );
                body.child(match review.pane {
                    Pane::Orders(pane) => {
                        content.child(items::render_orders(page, query, masked, pane, cx))
                    }
                    Pane::Timeline => content
                        .when(page.timeline.is_empty(), |d| {
                            d.child("此时还没有可见记录。")
                        })
                        .children(
                            page.timeline
                                .iter()
                                .enumerate()
                                .rev()
                                .map(|(i, e)| review_row(page, e, i, query, masked, cx)),
                        ),
                })
            }
        };
        Some(
            div()
                .size_full()
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|app, _, _, cx| app.take_over_workspace(cx)),
                )
                .on_key_down(cx.listener(move |app, event: &KeyDownEvent, window, cx| {
                    if event.keystroke.key == "escape" {
                        if let Some(pane) = back_to_orders {
                            app.select_order_pane(pane, cx);
                        } else {
                            app.close_review(window, cx);
                        }
                        cx.stop_propagation();
                    }
                }))
                .child(FocusScope::new(&self.focus).root().size_full().child(body))
                .into_any_element(),
        )
    }
}

impl Entry {
    fn instrument(&self) -> Option<Instrument> {
        Instrument::parse(
            self.market
                .as_deref()
                .or_else(|| self.plan.as_ref().map(|p| p.market.as_str()))?,
        )
    }

    fn title(&self) -> String {
        match self.kind.as_str() {
            "discussion" => match self.role.as_deref() {
                Some("user") => "原始讨论 · 我",
                Some("assistant") => "原始讨论 · 助手",
                _ => "原始讨论",
            },
            "system_version" => {
                return self
                    .revision
                    .map_or_else(|| "系统版本".into(), |v| format!("系统 v{v}"));
            }
            "proposal" => "计划",
            "decision" => "决策",
            "fill" => "成交",
            _ => "依据",
        }
        .into()
    }

    fn description(&self) -> String {
        let mut text = self.text.clone();
        if let Some(plan) = &self.plan {
            match (&*plan.method.kind, &plan.method.price) {
                ("limit", Some(price)) => text.push_str(&format!(" · 限价 {price}")),
                ("market", _) => text.push_str(" · 市价"),
                _ => {}
            }
        }
        if let Some(fee) = &self.fee {
            text.push_str(&format!(
                " · 手续费 {fee} {}",
                self.fee_asset.as_deref().unwrap_or_default()
            ));
        }
        text
    }
}

fn mask_button(
    page: &Snapshot,
    query: Query,
    known: i64,
    id: String,
    cx: &Context<Desktop>,
) -> Stateful<Div> {
    // An episode cannot be queried before its attribution was known.
    let episode = query.episode.filter(|id| {
        page.episodes
            .iter()
            .any(|round| round.episode_ref == *id && round.known_at_ms <= known)
    });
    button(Palette::get(cx), id, false)
        .child("遮住此后")
        .on_click(cx.listener(move |app, _, _, cx| {
            app.load_review(
                Query {
                    cutoff: known,
                    episode,
                },
                true,
                Target::Timeline,
                cx,
            )
        }))
}

fn review_row(
    page: &Snapshot,
    e: &Entry,
    i: usize,
    query: Query,
    masked: bool,
    cx: &Context<Desktop>,
) -> Div {
    let p = Palette::get(cx);
    let known = e.known_at_ms;
    let at = e.at_ms;
    let mut tools = row()
        .flex_wrap()
        .gap(px(8.))
        .child(
            div()
                .text_color(rgb(p.accent))
                .font_weight(FontWeight::SEMIBOLD)
                .child(e.title()),
        )
        .child(
            div()
                .text_color(rgb(p.muted))
                .child(format!("{} 可知", time(known))),
        )
        .when(at != known, |r| r.child(format!("发生于 {}", time(at))))
        .child(div().flex_1());
    if let Some(event) = e.refs.event_ref {
        let seq = e.seq.or_else(|| {
            page.timeline.iter().find_map(|row| {
                (row.refs.event_ref == Some(event))
                    .then_some(row.seq)
                    .flatten()
            })
        });
        tools = tools.child(
            button(p, format!("review-source-{i}"), false)
                .child("原消息")
                .on_click(cx.listener(move |app, _, window, cx| {
                    if !masked
                        && let Some(seq) = seq
                        && app.sessions[app.current].ready
                    {
                        app.close_review(window, cx);
                        app.open_dialogue_source(
                            app.current,
                            DialogueSource {
                                event_ref: event,
                                seq,
                            },
                            None,
                            window,
                            cx,
                        );
                    } else {
                        app.load_review(query, masked, Target::Source(event), cx);
                    }
                })),
        );
    }
    if e.kind == "fill"
        && !masked
        && let Some(chart) = DecisionChart::from_fill(page, e)
    {
        tools = tools.child(
            button(p, format!("review-blind-chart-{i}"), false)
                .child("盲判原图")
                .on_click(cx.listener(move |app, _, _, cx| {
                    app.load_review(query, true, Target::DecisionChart(chart), cx)
                })),
        );
    }
    if let Some(instrument) = e.instrument() {
        let key = ChartKey::new(instrument, Interval::H1);
        tools = tools.child(
            button(p, format!("review-chart-{i}"), false)
                .child("当时图表")
                .on_click(cx.listener(move |app, _, _, cx| {
                    app.load_review(query, masked, Target::Chart(key, at), cx)
                })),
        );
    }
    tools = tools.child(mask_button(
        page,
        query,
        known,
        format!("review-mask-{i}"),
        cx,
    ));
    let mut card = div().py(px(16.)).line_height(px(24.)).child(tools);
    if e.kind == "fill" {
        let plan = page.timeline.iter().find(|row| {
            row.kind == "proposal"
                && e.refs.item_ref.is_some()
                && row.refs.item_ref == e.refs.item_ref
                && row.refs.view_ref == e.refs.view_ref
        });
        let detail = plan
            .map(Entry::description)
            .or_else(|| e.limit_price.as_ref().map(|price| format!("限价 {price}")))
            .unwrap_or_else(|| "没有可核对的计划".into());
        card = card.child(
            div()
                .text_color(rgb(p.muted))
                .child(format!("计划　{detail}")),
        );
    }
    card.child(div().child(e.description()))
}
