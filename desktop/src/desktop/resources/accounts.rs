use super::*;
use crate::api::overview::{
    AccountDetail, AccountField, Observation, OverviewError, PersonalOverview, Positions, Side,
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
        if state.scope != Some(scope) || state.snapshot.is_none() {
            return body.child(note(
                p,
                if state.scope != Some(scope) {
                    "等待读取账户概况"
                } else {
                    state.notice.unwrap_or("正在读取账户概况…")
                },
            ));
        }
        let snapshot = state.snapshot.as_ref().unwrap();
        let now = Timestamp::now().as_millisecond();
        let mut found = false;
        for account in &snapshot.account_risk {
            let id = account.session_ref;
            if !self.overview_sessions.contains(&id) {
                continue;
            }
            let target = self.overview_source(id);
            if target.is_some_and(|index| self.is_navigation_revoked(index)) {
                continue;
            }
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
                Some(row) if row.observation.is_current(now) == Some(true) => {
                    item.children(account_lines(row).into_iter().map(|line| div().child(line)))
                }
                Some(_) => item.child(note(p, "观察已过期 · 余额和持仓待核实")),
                None => item.child(note(p, position_label(observation, positions))),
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
            self.read_accounts(None, cx);
        }
    }

    fn open_account_source(&mut self, id: Uuid, window: AnyWindowHandle, cx: &mut Context<Self>) {
        if self.account_scope() == self.accounts.scope
            && self.overview_sessions.contains(&id)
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
                    if app.accounts.pending != Some(token) || app.account_scope() != Some(scope) {
                        return None;
                    }
                    app.accounts.pending = None;
                    let jump = match result {
                        Ok((snapshot, listing)) => {
                            let jump = destination.filter(|(id, _)| {
                                app.overview_sessions.contains(id)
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

fn side_label(side: &Side) -> &'static str {
    match side {
        Side::Long => "多",
        Side::Short => "空",
    }
}

fn position_label(observation: Option<&Observation>, positions: Option<&Positions>) -> String {
    match positions {
        Some(Positions::Known(rows)) if rows.is_empty() => "空仓".into(),
        Some(Positions::Known(rows) | Positions::Partial(rows)) => {
            let entries = rows
                .iter()
                .map(|row| format!("{} {}", row.market, side_label(&row.side)))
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

fn account_lines(row: &AccountDetail) -> Vec<String> {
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
    if let AccountField::Known(margin) | AccountField::Partial(margin) = &row.margin {
        lines.push(format!(
            "{} · 可用保证金 {} · 占用 {}",
            margin.asset, margin.available, margin.used
        ));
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
                format!(
                    "{} {} {}",
                    position.market,
                    side_label(&position.side),
                    position.quantity
                )
            }));
        }
        AccountField::Unknown => lines.push("持仓待核实".into()),
    }
    lines
}
