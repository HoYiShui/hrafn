use super::*;
use crate::{
    api::CandleHistory,
    desktop::{dock::Tab, workspace_follow::WorkspaceBinding},
};

type MarketHistory = (CandleHistory, i64);

impl Desktop {
    pub(in crate::desktop) fn load_workspace_interval(
        &mut self,
        index: usize,
        binding: WorkspaceBinding,
        interval: Interval,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let session = &self.sessions[index];
        let key = ChartKey::new(session.selected_instrument(), interval);
        if !self.can_switch_workspace_interval(index, key, cx)
            || session.market.cached_chart(key).is_some()
        {
            self.apply_workspace_interval_if_current(index, &binding, key, None, window, cx);
            return;
        }
        let (client, _) = session.remote.clone().expect("bound workspace session");
        let handle = window.window_handle();
        let task = cx.background_spawn(async move { client.candle_history_with_cursor(key, None) });
        cx.spawn(async move |this, cx| {
            let history = task.await.ok();
            let _ = handle.update(cx, |_, window, cx| {
                let _ = this.update(cx, |app, cx| {
                    app.apply_workspace_interval_if_current(
                        index, &binding, key, history, window, cx,
                    );
                });
            });
        })
        .detach();
    }

    fn can_switch_workspace_interval(&self, index: usize, key: ChartKey, cx: &App) -> bool {
        let session = &self.sessions[index];
        !session.is_personal()
            && !session.is_loading_market_draft()
            && !session.has_attachments_for_other_chart(key, cx)
            && session.history_chart.is_none()
            && self.trade_replay.is_none()
    }

    fn apply_workspace_interval_if_current(
        &mut self,
        index: usize,
        binding: &WorkspaceBinding,
        key: ChartKey,
        history: Option<MarketHistory>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // Leave the current chart and market selection intact until this commit.
        if !self.consume_workspace_action_if_current(index, binding, window)
            || !self.can_switch_workspace_interval(index, key, cx)
        {
            return;
        }
        let session = &self.sessions[index];
        let cached = session.market.cached_chart(key).is_some();
        if !cached && history.is_none() {
            return;
        }
        self.cancel_chart_interaction(cx);
        self.clear_pair_pointer(cx);
        let session = &mut self.sessions[index];
        session.agent_layer.cancel_reveal();
        session.cancel_market_requests(cx);
        if !cached && let Some(history) = history {
            session
                .market
                .charts
                .insert(key, CachedChart::from_history(index, key, history, cx));
        }
        session.market.key = key;
        self.activate_cached_market_chart(index, key, ChartActivation::PreserveLayout, cx);
        self.open_workspace_dock(Tab::Chart, window, cx);
    }
}

impl CachedChart {
    pub(super) fn from_history(
        index: usize,
        key: ChartKey,
        (history, older_before_ms): MarketHistory,
        cx: &mut Context<Desktop>,
    ) -> Self {
        let mut chart = Chart::from_candle_history(key, history);
        chart.can_edit_drawings = false;
        let stream = MarketStream::new(older_before_ms, chart.last_closed_ms());
        Self {
            entity: Desktop::create_chart(chart, Some(index), cx),
            restored: false,
            stream,
            reads: MarketReads::default(),
        }
    }
}
