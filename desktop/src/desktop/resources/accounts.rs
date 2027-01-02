use super::*;
use crate::{
    api::overview::{
        AccountDetail, AccountField, Observation, OverviewError, PersonalOverview, Portfolio,
        Positions,
    },
    desktop::overview::{
        build_portfolio_lines, build_position_label, get_liquidation_distance,
        get_portfolio_for_visible_sources,
    },
};
use jiff::Timestamp;

#[derive(Clone, Copy, PartialEq, Eq)]
struct Scope {
    index: usize,
    history: u64,
    personal: usize,
    access: u64,
}

#[derive(Default)]
pub(in crate::desktop) struct Accounts {
    pub(super) opened: bool,
    scope: Option<Scope>,
    pending: Option<Uuid>,
    snapshot: Option<PersonalOverview>,
    notice: Option<&'static str>,
}

impl Desktop {
    fn account_scope(&self) -> Option<Scope> {
        let index = self.current;
        let personal = self.personal?;
        let session = &self.sessions[index];
        let owner = &self.sessions[personal];
        let (client, _) = session.remote.as_ref()?;
        let (owner_client, _) = owner.remote.as_ref()?;
        (self.has_resource_access(index)
            && self.discovery_error.is_none()
            && !self.is_navigation_revoked(personal)
            && owner_client.personal
            && client.shares_connection(owner_client))
        .then_some(Scope {
            index,
            history: session.history_generation,
            personal,
            access: owner.result_poll.access_generation,
        })
    }

    pub(super) fn render_accounts(&self, cx: &Context<Self>) -> Div {
        div().w_full().min_h_0().flex_1().child(
            div()
                .id("accounts-resources")
                .size_full()
                .overflow_y_scroll()
                .child(self.render_account_cards(cx)),
        )
    }

    fn render_account_cards(&self, cx: &Context<Self>) -> Div {
        let p = Palette::get(cx);
        let mut body = panel(p);
        let Some(scope) = self.account_scope() else {
            return body.child(note(p, "当前工作区无法读取个人授权账户"));
        };
        let state = &self.accounts;
        body = body.child(
            row().child(
                button(p, "resources-accounts-refresh", false)
                    .child("刷新账户")
                    .on_click(cx.listener(|app, _, _, cx| app.refresh_accounts(cx))),
            ),
        );
        if state.scope != Some(scope) {
            return body.child(note(p, "等待读取账户概况"));
        }
        let Some(snapshot) = state.snapshot.as_ref() else {
            return body.child(note(p, state.notice.unwrap_or("正在读取账户概况…")));
        };
        let now = Timestamp::now().as_millisecond();
        let portfolio = snapshot.portfolio.as_ref().filter(|p| p.is_current(now));
        let visible_portfolio = get_portfolio_for_visible_sources(
            snapshot.portfolio.as_ref(),
            &snapshot.account_risk,
            |id| self.is_overview_source_visible(id),
        );
        if let Some(summary) = visible_portfolio {
            body = body.child(if portfolio.is_some() {
                card(p)
                    .child(div().font_weight(FontWeight::MEDIUM).child("组合风险"))
                    .children(
                        build_portfolio_lines(summary, snapshot.account_risk.len())
                            .into_iter()
                            .map(|line| div().child(line)),
                    )
            } else {
                note(p, "组合风险汇总已过期")
            });
        }
        let mut found = false;
        for account in &snapshot.account_risk {
            let id = account.session_ref;
            if !self.is_overview_source_visible(id) {
                continue;
            }
            let target = self.overview_source(id);
            found = true;
            let title = target.map_or("账户来源", |index| self.navigation_title(index));
            let mut item = card(p).child(
                div()
                    .font_weight(FontWeight::MEDIUM)
                    .child(title.to_owned()),
            );
            let detail = snapshot
                .account_details
                .iter()
                .find(|row| row.session_ref == id);
            let (observation, positions) = account.risk.visible(now);
            if let Some(observation) = detail.map(|row| &row.observation).or(observation) {
                item = item.child(note(p, observation_label(observation)));
            }
            item = match detail {
                Some(row) if row.observation.is_current(now) == Some(true) => item.children(
                    build_account_lines(row, portfolio)
                        .into_iter()
                        .map(|line| div().child(line)),
                ),
                Some(_) => item.child(note(p, "观察已过期 · 余额和持仓待核实")),
                None => item.child(note(
                    p,
                    build_position_summary(id, observation, positions, portfolio),
                )),
            };
            body = body.child(
                item.child(
                    row().child(
                        button(p, format!("resources-account-{id}"), false)
                            .child("回到原会话")
                            .on_click(cx.listener(move |app, _, window, cx| {
                                app.open_account_source(id, window.window_handle(), cx);
                            })),
                    ),
                ),
            );
        }
        if !found {
            body = body.child(note(p, "暂无已授权的账户来源"));
        }
        body.children(state.notice.map(|notice| note(p, notice)))
    }

    pub(in crate::desktop) fn poll_accounts(&mut self, cx: &mut Context<Self>) {
        if self.accounts.opened {
            if self.dock_tab() == dock::Tab::Accounts
                && self
                    .accounts
                    .snapshot
                    .as_ref()
                    .and_then(|snapshot| snapshot.portfolio.as_ref())
                    .is_some_and(|p| !p.is_current(Timestamp::now().as_millisecond()))
            {
                cx.notify();
            }
            self.read_accounts(None, cx);
        }
    }

    fn open_account_source(&mut self, id: Uuid, window: AnyWindowHandle, cx: &mut Context<Self>) {
        if self.account_scope() == self.accounts.scope
            && self.is_overview_source_visible(id)
            && self
                .accounts
                .snapshot
                .as_ref()
                .is_some_and(|data| data.account_risk.iter().any(|row| row.session_ref == id))
        {
            self.read_accounts(Some((id, window)), cx);
        }
    }

    fn read_accounts(
        &mut self,
        destination: Option<(Uuid, AnyWindowHandle)>,
        cx: &mut Context<Self>,
    ) {
        let Some(scope) = self.account_scope() else {
            self.accounts.scope = None;
            self.accounts.pending = None;
            self.accounts.snapshot = None;
            return;
        };
        if self.accounts.scope != Some(scope) {
            self.accounts = Accounts {
                opened: true,
                scope: Some(scope),
                ..Default::default()
            };
        }
        if self.accounts.pending.is_some() && destination.is_none() {
            return;
        }
        let token = Uuid::new_v4();
        let read = hrafn_client::conversation::resource::ResourceRead {
            scope,
            request: token,
        };
        self.accounts.pending = Some(token);
        let (client, _) = self.sessions[scope.personal].remote.clone().unwrap();
        let detached = destination.filter(|(id, _)| self.overview_source(*id).is_none());
        let task = cx.background_spawn(async move {
            let snapshot = client.get_personal_accounts()?;
            let listing = detached.and_then(|(id, _)| {
                snapshot
                    .account_risk
                    .iter()
                    .any(|row| row.session_ref == id)
                    .then(|| {
                        client
                            .list_sessions()
                            .ok()?
                            .sessions
                            .into_iter()
                            .find(|row| row.session_ref == id)
                    })
                    .flatten()
            });
            Ok::<_, OverviewError>((snapshot, listing))
        });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let jump = this
                .update(cx, |app, cx| {
                    if !read.is_current(app.account_scope(), app.accounts.pending) {
                        return None;
                    }
                    app.accounts.pending = None;
                    let jump = match result {
                        Ok((snapshot, listing)) => {
                            let jump = destination.filter(|(id, _)| {
                                app.is_overview_source_visible(*id)
                                    && snapshot
                                        .account_risk
                                        .iter()
                                        .any(|row| row.session_ref == *id)
                            });
                            app.accounts.snapshot = Some(snapshot);
                            app.accounts.notice = if destination.is_some() && jump.is_none() {
                                Some("来源已失效或无权访问")
                            } else {
                                None
                            };
                            jump.map(|(id, window)| (id, window, listing))
                        }
                        Err(reason) => {
                            app.accounts.snapshot = None;
                            app.accounts.notice = Some(match reason {
                                OverviewError::Unavailable => "暂时无法读取账户概况",
                                OverviewError::Unsupported => "当前 Core 不支持账户概况",
                                OverviewError::Denied => "无权读取账户概况",
                                OverviewError::Invalid => "账户概况响应无效",
                            });
                            None
                        }
                    };
                    cx.notify();
                    jump
                })
                .ok()
                .flatten();
            if let Some((id, window, listing)) = jump {
                let _ = window.update(cx, |_, window, cx| {
                    let _ = this.update(cx, |app, cx| {
                        if app.account_scope() != Some(scope)
                            || !app.overview_sessions.contains(&id)
                        {
                            return;
                        }
                        let target = app.overview_source(id).or_else(|| {
                            let listing = listing?;
                            let client = app.session_directory_client()?.clone();
                            let index = app.sessions.len();
                            app.add_session(
                                listing.name,
                                SessionOrigin::Online(client, id),
                                window,
                                cx,
                            );
                            app.sessions[index].navigation_activity = listing.activity;
                            Some(index)
                        });
                        if let Some(target) = target.filter(|&index| {
                            !app.is_navigation_revoked(index) && !app.is_session_archived(index)
                        }) {
                            app.open_navigation_session(target, window, cx);
                            app.workspace.return_to_chat(window.viewport_size().width);
                        } else {
                            app.accounts.notice = Some("原会话已归档或当前不可打开");
                        }
                        cx.notify();
                    });
                });
            }
        })
        .detach();
        if destination.is_some() || self.accounts.snapshot.is_none() {
            cx.notify();
        }
    }
}

fn observation_label(observation: &Observation) -> String {
    let place = format!("{} · {}", observation.exchange, observation.network);
    Timestamp::from_millisecond(observation.observed_at_ms).map_or(place.clone(), |time| {
        format!(
            "{place} · 观察于 {} UTC",
            time.strftime("%Y-%m-%d %H:%M:%S")
        )
    })
}

fn build_position_summary(
    id: Uuid,
    observation: Option<&Observation>,
    positions: Option<&Positions>,
    portfolio: Option<&Portfolio>,
) -> String {
    match positions {
        Some(Positions::Known(rows)) if rows.is_empty() => "空仓".into(),
        Some(Positions::Known(rows) | Positions::Partial(rows)) => {
            let entries = rows
                .iter()
                .map(|row| {
                    let distance =
                        portfolio
                            .zip(observation)
                            .and_then(|(portfolio, observation)| {
                                get_liquidation_distance(
                                    portfolio,
                                    id,
                                    observation,
                                    &row.market,
                                    rows.iter().map(|row| row.market.as_str()),
                                )
                            });
                    build_position_label(&row.market, &row.side, None, distance)
                })
                .collect::<Vec<_>>()
                .join(" · ");
            if matches!(positions, Some(Positions::Partial(_))) {
                format!("部分持仓 · {entries}")
            } else {
                entries
            }
        }
        None if observation.is_some() => "观察已过期 · 余额和持仓待核实".into(),
        None => "余额和持仓待核实".into(),
    }
}

fn build_account_lines(row: &AccountDetail, portfolio: Option<&Portfolio>) -> Vec<String> {
    let mut lines = Vec::new();
    match &row.balances {
        AccountField::Known(rows) | AccountField::Partial(rows) => {
            if matches!(row.balances, AccountField::Partial(_)) {
                lines.push("部分余额可见".into());
            } else if rows.is_empty() {
                lines.push("余额列表为空".into());
            }
            lines.extend(
                rows.iter()
                    .map(|b| format!("{} · 可用 {} · 总额 {}", b.asset, b.available, b.total)),
            );
        }
        AccountField::Unknown => lines.push("余额待核实".into()),
    }
    match &row.margin {
        AccountField::Known(margin) | AccountField::Partial(margin) => {
            if matches!(row.margin, AccountField::Partial(_)) {
                lines.push("部分保证金可见".into());
            }
            lines.push(format!(
                "{} · 可用保证金 {} · 占用 {}",
                margin.asset, margin.available, margin.used
            ));
        }
        AccountField::Unknown => lines.push("保证金待核实".into()),
    }
    if let Some(amount) = &row.withdrawable {
        lines.push(format!("合约可提取 {amount} USDC"));
    }
    match &row.positions {
        AccountField::Known(rows) | AccountField::Partial(rows) => {
            if matches!(row.positions, AccountField::Partial(_)) {
                lines.push("部分持仓可见".into());
            } else if rows.is_empty() {
                lines.push("空仓".into());
            }
            lines.extend(rows.iter().map(|position| {
                let distance = portfolio.and_then(|portfolio| {
                    get_liquidation_distance(
                        portfolio,
                        row.session_ref,
                        &row.observation,
                        &position.market,
                        rows.iter().map(|row| row.market.as_str()),
                    )
                });
                build_position_label(
                    &position.market,
                    &position.side,
                    Some(&position.quantity),
                    distance,
                )
            }));
        }
        AccountField::Unknown => lines.push("持仓待核实".into()),
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::{
        AccountField, PersonalOverview, Uuid, build_account_lines, build_portfolio_lines,
        get_portfolio_for_visible_sources,
    };
    use serde_json::json;

    #[test]
    fn account_snapshot_filters_totals_and_matches_only_unique_legs() {
        let first = Uuid::from_u128(1);
        let second = Uuid::from_u128(2);
        let now = 1_800_000_000_000_i64;
        let snapshot: PersonalOverview = serde_json::from_value(json!({
            "schema_version": 1,
            "account_risk": [
                { "session_ref": first, "status": "current", "exchange": "hyperliquid",
                  "network": "replay", "observed_at_ms": now, "source_time_us": "1800000000000000",
                  "positions": { "kind": "known", "value": [{ "market": "ETH", "side": "long" }] } },
                { "session_ref": second, "status": "unknown" }
            ],
            "account_details": [{
                "session_ref": first, "exchange": "hyperliquid", "network": "replay",
                "observed_at_ms": now, "source_time_us": "1800000000000000",
                "balances": { "kind": "partial", "value": [{ "asset": "USDC", "total": "2", "available": "1" }] },
                "margin": { "kind": "partial", "value": { "asset": "USDC", "available": "1", "used": "1" } },
                "positions": { "kind": "known", "value": [{ "market": "ETH", "side": "long", "quantity": "0.0000000000000000001" }] }
            }],
            "portfolio": {
                "accounts": 2, "duplicates": 1, "current": 1, "stale": 0, "unknown": 1,
                "oldest_source_us": "1800000000000000", "latest_observed_ms": now,
                "gaps": { "positions": 0, "margin": 1, "pnl": 1, "liquidation": 0 },
                "groups": [{
                    "exchange": "hyperliquid", "network": "replay", "asset": "USDC",
                    "net": [{ "market": "ETH", "quantity": "0.0000000000000000001" }],
                    "margin_used": "1.0000000000000000001", "unrealized_pnl": null,
                    "distances": [{ "session_ref": first, "market": "ETH", "percent": "10.12345678" }]
                }]
            }
        })).unwrap();
        let portfolio = snapshot.portfolio.as_ref();
        let rows = &snapshot.account_risk;
        assert!(get_portfolio_for_visible_sources(portfolio, rows, |id| id == first).is_none());
        let portfolio = get_portfolio_for_visible_sources(portfolio, rows, |_| true).unwrap();
        assert!(portfolio.is_current(now + 30_000));
        assert!(!portfolio.is_current(now + 30_001));
        let summary = build_portfolio_lines(portfolio, rows.len()).join("\n");
        assert!(summary.contains("去重 0"));
        assert!(summary.contains("保证金占用 1.0000000000000000001"));
        assert!(summary.contains("ETH 0.0000000000000000001"));
        assert!(summary.contains("保证金 1 户"));

        let mut detail = snapshot.account_details.into_iter().next().unwrap();
        let lines = build_account_lines(&detail, Some(portfolio));
        assert!(lines.iter().any(|line| line == "部分余额可见"));
        assert!(lines.iter().any(|line| line == "部分保证金可见"));
        assert!(
            lines
                .iter()
                .any(|line| line == "ETH 多 0.0000000000000000001 · 距强平 10.12345678%")
        );
        let AccountField::Known(positions) = &mut detail.positions else {
            unreachable!();
        };
        positions.push(crate::api::overview::Position {
            market: "ETH".into(),
            side: crate::api::overview::Side::Short,
            quantity: "1".into(),
        });
        assert!(
            !build_account_lines(&detail, Some(portfolio))
                .iter()
                .any(|line| line.contains("距强平"))
        );
    }
}
