use super::*;
use std::collections::BTreeSet;

#[derive(Default)]
pub(super) struct Inbox {
    published: HashSet<Uuid>,
    latest_ms: Option<i64>,
    read: BTreeSet<Uuid>,
    expanded: Option<Uuid>,
}

impl Inbox {
    pub(super) fn update_publications(&mut self, snapshot: &WatchSnapshot) {
        let sent = snapshot
            .follow_ups
            .iter()
            .filter(|item| item.delivery == "sent");
        self.latest_ms = sent.clone().map(|item| item.queued_at_ms).max();
        self.published = sent.map(|item| item.message_ref).collect();
        self.expanded = self.expanded.filter(|id| self.published.contains(id));
    }

    pub(super) fn clear_publications(&mut self) {
        self.published.clear();
        self.latest_ms = None;
        self.expanded = None;
    }

    pub(super) fn is_unread(&self, id: Uuid) -> bool {
        self.published.contains(&id) && !self.read.contains(&id)
    }

    fn mark_read(&mut self, message: Option<Uuid>) -> bool {
        match message {
            Some(id) => self.published.contains(&id) && self.read.insert(id),
            None => {
                let before = self.read.len();
                self.read.extend(self.published.iter().copied());
                self.read.len() != before
            }
        }
    }
}

impl WatchPanel {
    pub(in crate::desktop) fn unread_count(&self) -> usize {
        self.inbox
            .published
            .iter()
            .filter(|id| !self.inbox.read.contains(id))
            .count()
    }

    pub(in crate::desktop) fn latest_activity_ms(&self) -> Option<i64> {
        self.inbox.latest_ms
    }

    pub(in crate::desktop) fn current_unread_count(&self) -> usize {
        if matches!(self.read, ReadState::Failed(_)) {
            return 0;
        }
        self.unread_count()
    }

    pub(in crate::desktop) fn restore_read_follow_ups(&mut self, ids: &BTreeSet<Uuid>) {
        self.inbox.read.extend(ids);
    }

    pub(in crate::desktop) fn read_follow_ups(&self) -> &BTreeSet<Uuid> {
        &self.inbox.read
    }

    pub(super) fn record_background_snapshot(&mut self, snapshot: WatchSnapshot) {
        // Only the foreground session retains a readable body or a chart source.
        self.inbox.update_publications(&snapshot);
        self.read = ReadState::Idle;
        self.failures = 0;
        self.next_read =
            Some(Instant::now() + Duration::from_secs(if snapshot.paginated { 30 } else { 12 }));
    }

    fn published_between(
        &self,
        after: Option<i64>,
        before: Option<i64>,
    ) -> impl Iterator<Item = &FollowUp> {
        self.last
            .iter()
            .flat_map(|(_, snapshot)| &snapshot.follow_ups)
            .filter(move |item| {
                item.delivery == "sent"
                    && i64::try_from(item.seq).is_ok_and(|seq| {
                        after.is_none_or(|lo| seq > lo) && before.is_none_or(|hi| seq < hi)
                    })
            })
    }
}

impl Desktop {
    pub(super) fn poll_background_watch(&mut self, cx: &mut Context<Self>) {
        let now = Instant::now();
        let mut slots = 2usize.saturating_sub(
            self.sessions
                .iter()
                .enumerate()
                .filter(|(i, s)| *i != self.current && s.watch.reading)
                .count(),
        );
        while slots > 0 {
            let next = self
                .sessions
                .iter()
                .enumerate()
                .filter(|(i, s)| {
                    *i != self.current
                        && !self.is_navigation_revoked(*i)
                        && s.remote.is_some()
                        && !s.is_personal()
                        && !s.navigation_activity.dialogue_only
                        && !s.watch.reading
                        && s.watch.next_read.is_none_or(|time| now >= time)
                })
                .min_by_key(|(_, s)| s.watch.next_read);
            let Some((index, _)) = next else { break };
            self.read_watch(index, false, cx);
            slots -= 1;
        }
    }

    pub(super) fn refresh_follow_up_rows(&self, index: usize, cx: &mut Context<Self>) {
        let conversation = &self.sessions[index].conversation;
        if !conversation.messages.is_empty() {
            conversation
                .scroll
                .remeasure_items(0..conversation.messages.len());
        }
        self.invalidate_timeline(index, cx);
    }

    pub(super) fn mark_follow_up_read(
        &mut self,
        index: usize,
        message: Option<Uuid>,
        cx: &mut Context<Self>,
    ) {
        if index != self.current {
            return;
        }
        if self.sessions[index].watch.inbox.mark_read(message) {
            self.save_read_follow_ups(index, cx);
            self.refresh_follow_up_rows(index, cx);
            cx.notify();
        }
    }

    pub(in crate::desktop) fn watch_standalone(&self, cx: &Context<Self>) -> Option<Div> {
        let card =
            self.follow_up_group(self.current, None, None, &cx.entity(), Palette::get(cx))?;
        Some(
            div()
                .flex()
                .flex_col()
                .flex_1()
                .min_h_0()
                .justify_end()
                .child(card),
        )
    }

    pub(in crate::desktop) fn watch_before_history(
        &self,
        index: usize,
        n: usize,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Option<Div> {
        if n != 0 {
            return None;
        }
        let first = self.sessions[index]
            .conversation
            .messages
            .first()?
            .identity
            .as_ref()?
            .seq;
        self.follow_up_group(index, None, Some(first), desktop, p)
    }

    pub(in crate::desktop) fn watch_after_message(
        &self,
        index: usize,
        n: usize,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Option<Div> {
        let messages = &self.sessions[index].conversation.messages;
        let after = messages[n].identity.as_ref()?.seq;
        let before = messages
            .get(n + 1)
            .and_then(|m| m.identity.as_ref())
            .map(|id| id.seq);
        self.follow_up_group(index, Some(after), before, desktop, p)
    }

    // Consecutive observations share one summary. The panel always lists every original.
    fn follow_up_group(
        &self,
        index: usize,
        after: Option<i64>,
        before: Option<i64>,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Option<Div> {
        let session = self.sessions.get(index).filter(|s| s.ready)?;
        let panel = &session.watch;
        let mut group = panel.published_between(after, before);
        let item = group.next()?;
        let total = group.count() + 1;
        let message = item.message_ref;
        let unread = panel.inbox.is_unread(message);
        let expanded = panel.inbox.expanded == Some(message) || (before.is_none() && unread);
        let summary = market_reply_summary(&item.text);
        let summary = if !item.is_published_market_reply() && summary.starts_with("计划复查（")
        {
            summary
                .split_once("） · ")
                .map(|(_, purpose)| purpose.to_owned())
                .unwrap_or(summary)
        } else {
            summary
        };
        let caption = if !expanded {
            panel
                .chart_drawings()
                .find_map(|draw| {
                    if draw.event != message {
                        return None;
                    }
                    let chart = &draw.snapshot;
                    let crate::annotation::Annotation::Horizontal { price, .. } = chart.annotation
                    else {
                        return None;
                    };
                    Some(format!(
                        "{} {} · 标线 {price}",
                        chart.instrument.label(),
                        chart.interval.label()
                    ))
                })
                .unwrap_or_else(|| summary.clone())
        } else if item.is_published_market_reply() {
            market_reply_title(&item.text, &summary)
        } else {
            "Watch 提醒".to_owned()
        };
        let toggle = desktop.clone();
        let source = desktop.clone();
        let header = row()
            .min_w_0()
            .gap(px(4.))
            .child(bell(if unread { p.accent } else { p.muted }))
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .truncate()
                    .text_size(px(13.))
                    .line_height(px(20.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgb(if unread { p.accent } else { p.muted }))
                    .child(caption),
            )
            .children(panel.close_chart_button(item, index, desktop, p))
            .child(
                button(p, format!("watch-open-{message}"), false)
                    .h(px(24.))
                    .px(px(5.))
                    .text_size(px(12.))
                    .child(if total > 1 {
                        format!("查看 {total} 条")
                    } else {
                        "原文".to_owned()
                    })
                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                    .on_click(move |_, _, cx| {
                        source.update(cx, |app, cx| app.open_watch_reply(index, message, cx))
                    }),
            )
            .child(
                button(p, format!("watch-toggle-{message}"), false)
                    .h(px(24.))
                    .px(px(5.))
                    .text_size(px(12.))
                    .aria_expanded(expanded)
                    .child(if expanded { "收起" } else { "展开" })
                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                    .on_click(move |_, _, cx| {
                        toggle.update(cx, |app, cx| {
                            if app.current != index
                                || !app.sessions[index].watch.inbox.published.contains(&message)
                            {
                                return;
                            }
                            app.sessions[index].watch.inbox.expanded =
                                (!expanded).then_some(message);
                            app.mark_follow_up_read(index, Some(message), cx);
                            app.refresh_follow_up_rows(index, cx);
                            cx.notify();
                        });
                    }),
            );
        let mut card = div()
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .rounded(px(9.))
            .bg(rgb(if unread { p.accent_fill } else { p.subtle }))
            .px(px(10.))
            .py(px(5.))
            .child(header);
        if expanded {
            card = card.child(
                div()
                    .min_w_0()
                    .w_full()
                    .line_clamp(2)
                    .whitespace_normal()
                    .text_color(rgb(p.text))
                    .text_size(px(13.))
                    .line_height(px(19.))
                    .child(summary),
            );
            let mut links = self
                .watch_drawing_links(index, message, desktop, p)
                .peekable();
            if links.peek().is_some() {
                card = card.child(
                    div()
                        .id(format!("watch-drawings-{message}"))
                        .min_w_0()
                        .w_full()
                        .mt(px(3.))
                        .max_h(px(66.))
                        .overflow_y_scroll()
                        .children(links),
                );
            }
        }
        Some(card)
    }
}

#[cfg(test)]
mod tests {
    use super::{FollowUp, Instant, Timestamp, Uuid, WatchPanel, WatchSnapshot};
    use serde_json::json;

    fn snapshot_for_tests() -> WatchSnapshot {
        let row = |seq: u64, delivery: &str| -> FollowUp {
            serde_json::from_value(json!({
                "input_ref": Uuid::new_v4(), "message_ref": Uuid::from_u128(seq.into()),
                "seq": seq, "received_at_ms": seq, "queued_at_ms": seq,
                "semantic_status": "processed", "delivery": delivery,
                "text": format!("第 {seq} 次跟进"), "event": {"kind":"discussion_timer"}
            }))
            .unwrap()
        };
        WatchSnapshot {
            follow_ups: vec![
                row(13, "response_lost"),
                row(11, "sent"),
                row(7, "sent"),
                row(3, "sent"),
            ],
            ..Default::default()
        }
    }

    #[test]
    fn only_published_follow_ups_appear_between_the_original_questions() {
        let mut panel = WatchPanel::default();
        panel.apply_read(Ok(snapshot_for_tests()), Timestamp::now());
        let seq = |lo, hi| {
            panel
                .published_between(lo, hi)
                .map(|i| i.seq)
                .collect::<Vec<_>>()
        };
        assert_eq!(seq(None, Some(4)), [3]);
        assert_eq!(seq(Some(4), Some(9)), [7]);
        assert_eq!(seq(Some(9), None), [11]);
        assert_eq!(seq(None, None), [11, 7, 3]);
    }

    #[test]
    fn switching_sessions_preserves_badges_without_carrying_bodies_or_overwriting_new_reads() {
        let mut panel = WatchPanel::default();
        let now = Instant::now();
        let first = panel.begin_read(now, true).unwrap();
        panel.deactivate();
        let second = panel.begin_read(now, true).unwrap();
        assert!(!panel.complete_read(first));
        assert!(panel.begin_read(now, true).is_none());
        assert!(panel.complete_read(second));
        panel.record_background_snapshot(snapshot_for_tests());
        assert_eq!(panel.unread_count(), 3);
        assert_eq!(panel.latest_activity_ms(), Some(11));
        assert!(panel.last.is_none());
        assert!(panel.chart_drawings().next().is_none());
        panel.activate();
        panel.apply_read(Ok(snapshot_for_tests()), Timestamp::now());
        assert!(panel.inbox.mark_read(Some(Uuid::from_u128(11))));
        assert!(!panel.inbox.mark_read(Some(Uuid::from_u128(11))));
        assert!(!panel.inbox.mark_read(Some(Uuid::from_u128(13))));
        panel.deactivate();
        assert_eq!(panel.unread_count(), 2);
        assert!(panel.last.is_none());
        let mut reopened = WatchPanel::default();
        reopened.restore_read_follow_ups(panel.read_follow_ups());
        reopened.record_background_snapshot(snapshot_for_tests());
        assert_eq!(reopened.unread_count(), 2);
        assert!(reopened.inbox.mark_read(None));
        assert_eq!(reopened.unread_count(), 0);
        panel.revoke_access();
        assert_eq!(panel.unread_count(), 0);
        assert_eq!(panel.latest_activity_ms(), None);
    }
}
