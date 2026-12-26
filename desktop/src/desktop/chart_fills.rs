use super::*;
use jiff::Timestamp;
use std::time::Duration;

#[derive(Default)]
pub(super) struct FillReads {
    target: Option<Entity<Chart>>,
    pending: Option<Uuid>,
}

impl Desktop {
    pub(super) fn start_fill_refresh(&self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(1)).await;
                if this.update(cx, Self::refresh_chart_fills).is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    pub(in crate::desktop) fn sync_fill_target(&mut self, layout: Layout, cx: &mut Context<Self>) {
        let session = &self.sessions[self.current];
        let target = if let Some(replay) = &self.trade_replay {
            Some(&replay.chart)
        } else if session.remote.is_some()
            && session.ready
            && session.history_chart.is_none()
            && layout != Layout::Single(Pane::Chat)
        {
            session.chart.as_ref()
        } else {
            None
        };
        if target == self.fill_reads.target.as_ref() {
            return;
        }
        let previous = std::mem::replace(&mut self.fill_reads.target, target.cloned());
        self.fill_reads.pending = None;
        if let Some(previous) = previous {
            previous.update(cx, |chart, cx| {
                chart.fills = Default::default();
                cx.notify();
            });
        }
        self.refresh_chart_fills(cx);
    }

    pub(super) fn refresh_chart_fills(&mut self, cx: &mut Context<Self>) {
        if self.fill_reads.pending.is_some() {
            return;
        }
        let Some(entity) = self.fill_reads.target.clone() else {
            return;
        };
        let Some((client, session)) = self.sessions[self.current].remote.clone() else {
            return;
        };
        let chart = entity.read(cx);
        let Some(first) = chart.bars.first() else {
            return;
        };
        let (left, right) = chart.visible_range_ms();
        let from = left.max(first.time.as_millisecond());
        let through = right.min(if chart.replaying {
            chart.as_of_ms
        } else {
            Timestamp::now().as_millisecond()
        });
        if through < from {
            return;
        }
        let instrument = chart.instrument;
        let read = Uuid::new_v4();
        self.fill_reads.pending = Some(read);
        let request = cx.background_spawn(async move {
            client.list_chart_fills(session, instrument, from, through)
        });
        cx.spawn(async move |this, cx| {
            let result = request.await;
            let _ = this.update(cx, |app, cx| {
                if app.fill_reads.pending != Some(read)
                    || app.sessions[app.current].remote.as_ref().map(|(_, id)| *id) != Some(session)
                {
                    return;
                }
                app.fill_reads.pending = None;
                entity.update(cx, |chart, cx| {
                    if chart.fills.apply(result) {
                        cx.notify();
                    }
                });
            });
        })
        .detach();
    }
}
