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
        let target = if session.navigation_activity.dialogue_only {
            None
        } else if let Some(replay) = &self.trade_replay {
            Some(&replay.chart)
        } else if !session.is_personal()
            && session.remote.is_some()
            && session.ready
            && session.history_chart.is_none()
            && layout != Layout::Single(Pane::Chat)
        {
            session.chart.as_ref()
        } else {
            None
        };
        if target == self.fill_reads.target.as_ref() {
            if let Some(target) = target.cloned() {
                self.sync_fill_range(&target, cx);
            }
            return;
        }
        let target = target.cloned();
        self.clear_fill_target(cx);
        self.fill_reads.target = target;
        self.refresh_chart_fills(cx);
    }

    pub(super) fn clear_fill_target(&mut self, cx: &mut Context<Self>) {
        if let Some(previous) = self.fill_reads.target.take() {
            self.clear_fill_read(&previous, cx);
        }
    }

    fn clear_fill_read(&mut self, entity: &Entity<Chart>, cx: &mut Context<Self>) {
        self.fill_reads.pending = None;
        entity.update(cx, |chart, cx| {
            if chart.fills.apply(Ok(Default::default())) {
                cx.notify();
            }
        });
    }

    fn sync_fill_range(
        &mut self,
        entity: &Entity<Chart>,
        cx: &mut Context<Self>,
    ) -> Option<(i64, i64)> {
        let range = readable_fill_range(entity.read(cx));
        if range.is_none() {
            self.clear_fill_read(entity, cx);
        }
        range
    }

    pub(super) fn refresh_chart_fills(&mut self, cx: &mut Context<Self>) {
        // A timer can fire after session selection but before layout drops the old chart.
        let session = &self.sessions[self.current];
        if session.is_personal() || session.navigation_activity.dialogue_only {
            return;
        }
        let Some(entity) = self.fill_reads.target.clone() else {
            return;
        };
        let Some((from, through)) = self.sync_fill_range(&entity, cx) else {
            return;
        };
        if self.fill_reads.pending.is_some() {
            return;
        }
        let Some((client, session)) = self.sessions[self.current].remote.clone() else {
            return;
        };
        let instrument = entity.read(cx).instrument;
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
                if app.sync_fill_range(&entity, cx).is_none() {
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

fn readable_fill_range(chart: &Chart) -> Option<(i64, i64)> {
    let first = chart.bars.first()?.time.as_millisecond();
    let (left, right) = chart.visible_range_ms();
    let cutoff = if chart.replaying {
        chart.as_of_ms
    } else {
        Timestamp::now().as_millisecond()
    };
    let from = left.max(first);
    let through = right.min(cutoff);
    (from <= through).then_some((from, through))
}

#[cfg(test)]
mod tests {
    use super::{Chart, Timestamp, readable_fill_range};
    use crate::annotation::{Annotation, Price};

    #[test]
    fn readable_range_requires_intersection_and_includes_its_endpoints() {
        let mut chart = Chart::example();
        let hour = chart.interval_ms;
        let first = chart.bars[0].time.as_millisecond();
        let marker = |start_ms| Annotation::Horizontal {
            start_ms,
            price: Price::from_dollars(51_000),
        };
        chart.reveal_annotation(marker(first - 12 * hour - 1));
        assert_eq!(readable_fill_range(&chart), None);
        chart.reveal_annotation(marker(first - 12 * hour));
        assert_eq!(readable_fill_range(&chart), Some((first, first)));
        chart.reveal_annotation(marker(Timestamp::now().as_millisecond() + 24 * hour));
        assert_eq!(readable_fill_range(&chart), None);

        chart.replaying = true;
        chart.as_of_ms = first + 6 * hour;
        chart.reveal_annotation(marker(first));
        assert_eq!(readable_fill_range(&chart), Some((first, chart.as_of_ms)));
    }
}
