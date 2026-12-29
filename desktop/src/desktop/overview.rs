use super::{
    layout::{button, row},
    *,
};
use crate::api::overview::{AccountRisk, Observation, Portfolio, Positions, Side};
use gpui::prelude::FluentBuilder;
use jiff::Timestamp;
use std::time::Duration;

pub(super) struct Overview {
    token: Uuid,
    rows: Vec<AccountRisk>,
    portfolio: Option<Portfolio>,
    notice: Option<&'static str>,
}

impl Overview {
    pub(super) fn expire(&mut self) -> bool {
        let now = Timestamp::now().as_millisecond();
        let mut changed = false;
        for item in &mut self.rows {
            changed |= item.risk.expire(now);
        }
        if self.portfolio.as_ref().is_some_and(|p| !p.is_current(now)) {
            self.portfolio = None;
            self.notice = Some("汇总已过期，等待读取");
            changed = true;
        }
        changed
    }

    pub(super) fn lines(&self, desktop: &Desktop) -> Vec<String> {
        let now = Timestamp::now().as_millisecond();
        let is_source_visible = |id| desktop.is_overview_source_visible(id);
        if self.rows.is_empty() {
            return vec![self.notice.unwrap_or("暂无已授权的账户来源").into()];
        }
        let portfolio = self.portfolio.as_ref().filter(|p| p.is_current(now));
        self.rows
            .iter()
            .map(|item| {
                let session_ref = item.session_ref;
                let source_portfolio = portfolio.filter(|_| is_source_visible(session_ref));
                let (observation, positions) = item.risk.visible(now);
                let Some(obs) = observation else {
                    return "持仓未确认".into();
                };
                let Ok(observed) = Timestamp::from_millisecond(obs.observed_at_ms) else {
                    return "持仓未确认".into();
                };
                let time = observed.strftime("%Y-%m-%d %H:%M:%S");
                let detail = match positions {
                    None => "观察已过期 · 持仓未确认".into(),
                    Some(Positions::Known(items)) if items.is_empty() => "空仓".into(),
                    Some(Positions::Known(items) | Positions::Partial(items)) => {
                        let prefix = if matches!(positions, Some(Positions::Partial(_))) {
                            "部分可见 · "
                        } else {
                            ""
                        };
                        let labels = items
                            .iter()
                            .map(|item| {
                                let distance = source_portfolio.and_then(|portfolio| {
                                    get_liquidation_distance(
                                        portfolio,
                                        session_ref,
                                        obs,
                                        &item.market,
                                        items.iter().map(|item| item.market.as_str()),
                                    )
                                });
                                build_position_label(&item.market, &item.side, None, distance)
                            })
                            .collect::<Vec<_>>()
                            .join("  ·  ");
                        format!("{prefix}{labels}")
                    }
                };
                format!(
                    "{detail}\n{} · {} · 观察于 {time} UTC",
                    obs.exchange, obs.network
                )
            })
            .chain(
                get_portfolio_for_visible_sources(portfolio, &self.rows, &is_source_visible)
                    .map(|portfolio| build_portfolio_lines(portfolio, self.rows.len()).join("\n")),
            )
            .collect()
    }
}

pub(super) fn get_portfolio_for_visible_sources<'a>(
    portfolio: Option<&'a Portfolio>,
    rows: &[AccountRisk],
    mut is_source_visible: impl FnMut(Uuid) -> bool,
) -> Option<&'a Portfolio> {
    // The server deduplicates accounts and the totals have no per-source breakdown.
    portfolio.filter(|portfolio| {
        portfolio.accounts > 0
            && portfolio.accounts <= rows.len()
            && rows.iter().all(|row| is_source_visible(row.session_ref))
    })
}

pub(super) fn build_portfolio_lines(portfolio: &Portfolio, source_count: usize) -> Vec<String> {
    // The wire duplicate count can include sources omitted for lack of read access.
    let duplicates = portfolio
        .duplicates
        .min(source_count.saturating_sub(portfolio.accounts));
    let mut lines = vec![format!(
        "{} 个账户 · 当前 {} · 过期 {} · 未知 {} · 去重 {}",
        portfolio.accounts, portfolio.current, portfolio.stale, portfolio.unknown, duplicates
    )];
    for group in &portfolio.groups {
        lines.push(format!(
            "{} · {} · {} · 保证金占用 {} · 未实现盈亏 {}",
            group.exchange,
            group.network,
            group.asset.as_deref().unwrap_or("币种未知"),
            group.margin_used.as_deref().unwrap_or("—"),
            group.unrealized_pnl.as_deref().unwrap_or("—")
        ));
        if !group.net.is_empty() {
            lines.push(format!(
                "可见净敞口（数量） {}",
                group
                    .net
                    .iter()
                    .map(|net| format!("{} {}", net.market, net.quantity))
                    .collect::<Vec<_>>()
                    .join(" · ")
            ));
        }
    }
    let gaps = &portfolio.gaps;
    if portfolio.current > 0 {
        lines.push(format!(
            "仅计已知值 · 当前缺口 持仓 {} 户 / 保证金 {} 户 / 盈亏 {} 笔 / 距强平 {} 笔",
            gaps.positions, gaps.margin, gaps.pnl, gaps.liquidation
        ));
    }
    lines
}

pub(super) fn get_liquidation_distance<'a, 'm>(
    portfolio: &'a Portfolio,
    session_ref: Uuid,
    observation: &Observation,
    market: &str,
    markets: impl Iterator<Item = &'m str>,
) -> Option<&'a str> {
    // The wire distance identifies a market within a source, without a leg identifier.
    if markets.filter(|&item| item == market).take(2).count() != 1 {
        return None;
    }
    let mut matches = portfolio
        .groups
        .iter()
        .filter(|group| {
            group.exchange == observation.exchange && group.network == observation.network
        })
        .flat_map(|group| &group.distances)
        .filter(|entry| entry.session_ref == session_ref && entry.market == market);
    let distance = matches.next()?;
    matches
        .next()
        .is_none()
        .then_some(distance.percent.as_str())
}

pub(super) fn build_position_label(
    market: &str,
    side: &Side,
    quantity: Option<&str>,
    distance: Option<&str>,
) -> String {
    let direction = match side {
        Side::Long => "多",
        Side::Short => "空",
    };
    let mut label = format!("{market} {direction}");
    if let Some(quantity) = quantity {
        label.push(' ');
        label.push_str(quantity);
    }
    if let Some(distance) = distance {
        label.push_str(" · 距强平 ");
        label.push_str(distance);
        label.push('%');
    }
    label
}

impl Desktop {
    pub(super) fn is_overview_source_visible(&self, id: Uuid) -> bool {
        self.overview_sessions.contains(&id)
            && self.overview_source(id).is_none_or(|index| {
                !self.is_navigation_revoked(index) && !self.is_session_archived(index)
            })
    }

    pub(super) fn overview_source(&self, id: Uuid) -> Option<usize> {
        if !self.overview_sessions.contains(&id) {
            return None;
        }
        let (client, _) = self.sessions[self.current].remote.as_ref()?;
        self.sessions.iter().position(|s| {
            s.remote.as_ref().is_some_and(|(other, session)| {
                *session == id && !other.personal && client.shares_connection(other)
            })
        })
    }

    fn read_overview(
        &mut self,
        destination: Option<Uuid>,
        automatic: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let index = self.current;
        let s = &mut self.sessions[index];
        if self.personal != Some(index) || !s.ready || s.history_error.is_some() {
            return;
        }
        let Some((client, _)) = s.remote.clone() else {
            return;
        };
        let token = Uuid::new_v4();
        if automatic && let Some(panel) = &mut s.overview {
            panel.token = token;
        } else {
            s.overview = Some(Overview {
                token,
                rows: vec![],
                portfolio: None,
                notice: Some("正在读取账户概况…"),
            });
            cx.notify();
        }
        let task = cx.background_spawn(async move { client.get_personal_overview() });
        cx.spawn_in(window, async move |this, cx| {
            let result = task.await;
            let repeat = this
                .update_in(cx, |app, window, cx| {
                    if app.current != index || app.personal != Some(index) {
                        return false;
                    }
                    let Some(panel) = app.sessions[index]
                        .overview
                        .as_mut()
                        .filter(|p| p.token == token)
                    else {
                        return false;
                    };
                    cx.notify();
                    match result {
                        Err(reason) => {
                            panel.rows.clear();
                            panel.portfolio = None;
                            use crate::api::overview::OverviewError::*;
                            panel.notice = Some(match reason {
                                Unavailable => "暂时无法读取账户概况，5 秒后重试",
                                Unsupported => "当前 Core 不支持账户概况，请升级 Core",
                                Denied => "无权读取账户概况",
                                Invalid => "账户概况响应无效，请重试",
                            });
                            // Recheck facts only. A delayed retry must never navigate on its own.
                            return matches!(reason, Unavailable);
                        }
                        Ok(overview) => {
                            panel.portfolio = overview.portfolio;
                            panel.rows = overview.account_risk;
                            panel.notice = None;
                            panel.expire();
                        }
                    }
                    if let Some(id) = destination {
                        if !panel.rows.iter().any(|r| r.session_ref == id) {
                            panel.notice = Some("来源已失效或无权访问");
                        } else if let Some(target) = app
                            .overview_source(id)
                            .filter(|i| !app.is_session_archived(*i))
                        {
                            app.select_session(target, window, cx);
                            app.workspace.return_to_chat(window.viewport_size().width);
                            return false;
                        }
                    }
                    true
                })
                .unwrap_or(false);
            if repeat {
                cx.background_executor().timer(Duration::from_secs(5)).await;
                let _ = this.update_in(cx, |app, window, cx| {
                    if app.current == index
                        && app.sessions[index]
                            .overview
                            .as_ref()
                            .is_some_and(|p| p.token == token)
                    {
                        app.read_overview(None, true, window, cx);
                    }
                });
            }
        })
        .detach();
    }

    pub(super) fn overview_panel(&self, cx: &Context<Self>) -> Option<Div> {
        let index = self.current;
        let s = &self.sessions[index];
        if self.personal != Some(index) || !s.ready || s.history_error.is_some() {
            return None;
        }
        let p = Palette::get(cx);
        let mut body = div()
            .flex()
            .flex_col()
            .flex_shrink_0()
            .mx(px(16.))
            .mb(px(8.))
            .gap(px(8.))
            .text_color(rgb(p.text))
            .text_size(px(14.))
            .line_height(px(20.));
        if let Some(panel) = &s.memory {
            return Some(self.memory_panel(body, panel, cx));
        }
        if s.today.open {
            return Some(self.today_panel(body, cx));
        }
        let Some(panel) = &s.overview else {
            let controls = row()
                .flex_wrap()
                .gap(px(4.))
                .child(self.today_button(cx))
                .child(self.memory_button(cx));
            return Some(
                body.child(
                    controls.child(
                        button(p, "personal-overview", false)
                            .child("账户概况")
                            .on_click(cx.listener(move |app, _, window, cx| {
                                if app.current == index {
                                    app.read_overview(None, false, window, cx);
                                }
                            })),
                    ),
                ),
            );
        };
        body =
            body.child(
                row()
                    .gap(px(4.))
                    .child(
                        div()
                            .text_size(px(18.))
                            .line_height(px(24.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child("账户概况"),
                    )
                    .child(div().flex_1())
                    .child(button(p, "overview-refresh", false).child("刷新").on_click(
                        cx.listener(move |app, _, window, cx| {
                            if app.current == index {
                                app.read_overview(None, false, window, cx);
                            }
                        }),
                    ))
                    .child(
                        button(p, "overview-close", false)
                            .child("关闭")
                            .on_click(cx.listener(move |app, _, _, cx| {
                                app.sessions[index].overview = None;
                                cx.notify();
                            })),
                    ),
            );
        let mut list = div()
            .id("overview-rows")
            .max_h(px(224.))
            .overflow_y_scroll();
        if !panel.rows.is_empty()
            && let Some(notice) = panel.notice
        {
            list = list.child(notice);
        }
        let mut lines = panel.lines(self);
        if !panel.rows.is_empty()
            && lines.len() > panel.rows.len()
            && let Some(summary) = lines.pop()
        {
            list = list.child(
                div()
                    .w_full()
                    .pb(px(8.))
                    .text_color(rgb(p.text))
                    .child(summary),
            );
        }
        for (i, line) in lines.into_iter().enumerate() {
            let mut card = div().py(px(8.)).w_full();
            if let Some(item) = panel.rows.get(i) {
                let id = item.session_ref;
                let mut header = row().gap(px(8.)).font_weight(FontWeight::MEDIUM);
                if let Some(target) = self.overview_source(id) {
                    header = header.child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .child(self.navigation_title(target).to_owned()),
                    );
                    if self.is_session_archived(target) {
                        header = header.child("来源已归档");
                    } else {
                        header = header.child(
                            button(p, format!("overview-source-{id}"), false)
                                .child("回到会话")
                                .on_click(cx.listener(move |app, _, window, cx| {
                                    if app.current == index
                                        && app.sessions[index].overview.as_ref().is_some_and(|p| {
                                            p.rows.iter().any(|r| r.session_ref == id)
                                        })
                                    {
                                        app.read_overview(Some(id), false, window, cx);
                                    }
                                })),
                        );
                    }
                } else {
                    header = header.child(format!("未连接的来源 · {}", &id.to_string()[..8]));
                }
                card = card.child(header);
            }
            let (detail, metadata) = line
                .split_once('\n')
                .map_or((line.as_str(), None), |(a, b)| (a, Some(b)));
            list = list.child(
                card.child(
                    div()
                        .text_color(rgb(
                            if detail.contains("未确认") || detail.starts_with("部分可见") {
                                p.warning
                            } else {
                                p.text
                            },
                        ))
                        .child(detail.to_owned()),
                )
                .when_some(metadata, |card, text| {
                    card.child(
                        div()
                            .text_size(px(14.))
                            .text_color(rgb(p.muted))
                            .child(text.to_owned()),
                    )
                }),
            );
        }
        Some(body.child(list))
    }
}
