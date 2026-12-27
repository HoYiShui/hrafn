use super::{
    layout::{button, row},
    *,
};
use crate::api::overview::{AccountRisk, Positions, Side};
use gpui::prelude::FluentBuilder;
use jiff::Timestamp;
use std::time::Duration;

pub(super) struct Overview {
    token: Uuid,
    rows: Vec<AccountRisk>,
    notice: Option<&'static str>,
}

impl Overview {
    pub(super) fn expire(&mut self) -> bool {
        let now = Timestamp::now().as_millisecond();
        let mut changed = false;
        for item in &mut self.rows {
            changed |= item.risk.expire(now);
        }
        changed
    }

    pub(super) fn lines(&self) -> Vec<String> {
        if self.rows.is_empty() {
            return vec![self.notice.unwrap_or("暂无已授权的账户来源").into()];
        }
        let now = Timestamp::now().as_millisecond();
        self.rows
            .iter()
            .map(|item| {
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
                                let direction = match item.side {
                                    Side::Long => "多",
                                    Side::Short => "空",
                                };
                                format!("{} {direction}", item.market)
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
            .collect()
    }
}

impl Desktop {
    fn overview_source(&self, id: Uuid) -> Option<usize> {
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
                        Ok(rows) => {
                            panel.rows = rows;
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
            .mx(px(8.))
            .mb(px(5.))
            .rounded(px(9.))
            .text_size(px(13.))
            .line_height(px(19.));
        let Some(panel) = &s.overview else {
            return Some(
                body.child(
                    row().child(
                        button(p, "personal-overview", true)
                            .h(px(28.))
                            .child("账户概况  ›")
                            .on_click(cx.listener(move |app, _, window, cx| {
                                if app.current == index {
                                    app.read_overview(None, false, window, cx);
                                }
                            })),
                    ),
                ),
            );
        };
        body = body.bg(rgb(p.hover)).px(px(9.)).py(px(5.)).child(
            row()
                .gap(px(4.))
                .child(div().font_weight(FontWeight::MEDIUM).child("账户概况"))
                .child(div().flex_1())
                .child(
                    button(p, "overview-refresh", true)
                        .h(px(26.))
                        .child("刷新")
                        .on_click(cx.listener(move |app, _, window, cx| {
                            if app.current == index {
                                app.read_overview(None, false, window, cx);
                            }
                        })),
                )
                .child(
                    button(p, "overview-close", false)
                        .h(px(26.))
                        .child("关闭")
                        .on_click(cx.listener(move |app, _, _, cx| {
                            app.sessions[index].overview = None;
                            cx.notify();
                        })),
                ),
        );
        let mut list = div()
            .id("overview-rows")
            .max_h(px(190.))
            .overflow_y_scroll();
        if !panel.rows.is_empty()
            && let Some(notice) = panel.notice
        {
            list = list.child(notice);
        }
        for (i, line) in panel.lines().into_iter().enumerate() {
            let mut card = div().py(px(5.)).w_full();
            if let Some(item) = panel.rows.get(i) {
                let id = item.session_ref;
                let mut header = row().gap(px(5.)).text_color(rgb(p.muted));
                if let Some(target) = self.overview_source(id) {
                    header = header.child(
                        div()
                            .flex_1()
                            .truncate()
                            .child(self.navigation_title(target).to_owned()),
                    );
                    if self.is_session_archived(target) {
                        header = header.child("来源已归档");
                    } else {
                        header = header.child(
                            button(p, format!("overview-source-{id}"), false)
                                .h(px(24.))
                                .text_color(rgb(p.accent))
                                .child("回到会话 ›")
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
                            .text_size(px(12.))
                            .text_color(rgb(p.muted))
                            .child(text.to_owned()),
                    )
                }),
            );
        }
        Some(body.child(list))
    }
}
