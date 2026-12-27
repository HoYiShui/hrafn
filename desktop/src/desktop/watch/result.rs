use super::{
    Desktop, FollowUp, Palette, ReadState, Watch, WatchPanel, button, market_reply_summary, row,
};
use crate::api::{DialogueSource, MessageState};
use gpui::*;

fn is_observation_result(item: &FollowUp, watch: &Watch) -> bool {
    // Sources cover the entire batch, including checks that did not trigger.
    match item.event.kind.as_str() {
        "observation" => item.event.watch_ref == Some(watch.watch_ref),
        "market_observation" => item.event.checks.iter().any(|check| {
            check.watch_ref == watch.watch_ref
                && check.disposition.as_deref() == Some("triggered")
                && check.sample.status == "current"
                && watch
                    .record_ref
                    .is_none_or(|id| check.record_ref == Some(id))
        }),
        _ => false,
    }
}

impl WatchPanel {
    fn list_observation_results(&self, source: DialogueSource) -> impl Iterator<Item = &FollowUp> {
        self.last
            .iter()
            .filter(|_| matches!(self.read, ReadState::Idle))
            .flat_map(move |(_, snapshot)| {
                snapshot.follow_ups.iter().filter(move |item| {
                    item.delivery == "sent"
                        && item.event.sources.contains(&source)
                        && snapshot.watches.iter().any(|watch| {
                            watch.origin == Some(source)
                                && watch.kind == "observation"
                                && watch.status == "completed"
                                && watch.stage.as_deref() != Some("expired")
                                && is_observation_result(item, watch)
                        })
                })
            })
    }
}

impl Desktop {
    fn get_watch_source(&self, index: usize, row_index: usize) -> Option<DialogueSource> {
        let session = self.sessions.get(index)?;
        if index != self.current
            || !session.ready
            || self.is_navigation_revoked(index)
            || session.navigation_activity.dialogue_only
        {
            return None;
        }
        let message = session.conversation.messages.get(row_index)?;
        let id = message.http_identity()?;
        if matches!(message.state, MessageState::Withdrawn)
            || (message.text.is_none() && message.discussion.is_none())
        {
            return None;
        }
        Some(DialogueSource {
            event_ref: id.event_ref,
            seq: id.seq,
        })
    }

    pub(in crate::desktop) fn watch_result_links(
        &self,
        index: usize,
        row_index: usize,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Vec<Div> {
        let Some(source) = self.get_watch_source(index, row_index) else {
            return Vec::new();
        };
        self.sessions[index]
            .watch
            .list_observation_results(source)
            .map(move |item| {
                let message = item.message_ref;
                let target = desktop.clone();
                let link = button(
                    p,
                    format!("watch-result-{}-{message}", source.event_ref),
                    true,
                )
                .h(px(28.))
                .child("查看观察结果")
                .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                .on_click(move |_, _, cx| {
                    target.update(cx, |app, cx| {
                        if app.get_watch_source(index, row_index) == Some(source)
                            && app.sessions[index]
                                .watch
                                .list_observation_results(source)
                                .any(|item| item.message_ref == message)
                        {
                            app.open_watch_reply(index, message, cx);
                        }
                    });
                });
                row().min_w_0().gap(px(8.)).child(link).child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .truncate()
                        .text_size(px(13.))
                        .text_color(rgb(p.muted))
                        .child(market_reply_summary(&item.text)),
                )
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::{DialogueSource, FollowUp, ReadState, WatchPanel};
    use crate::api::watch::{WatchReadError, WatchSnapshot};
    use jiff::Timestamp;
    use serde_json::json;
    use uuid::Uuid;

    #[test]
    fn only_completed_observations_with_matching_published_results_link_to_the_source() {
        let source = DialogueSource {
            event_ref: Uuid::new_v4(),
            seq: 4,
        };
        let origin = json!({"event_ref":source.event_ref,"seq":source.seq});
        let watch = Uuid::new_v4();
        let record = Uuid::new_v4();
        let mut page = WatchSnapshot::default();
        page.watches.push(
            serde_json::from_value(json!({
                "watch_ref":watch,"kind":"observation","revision":3,"status":"completed",
                "origin":origin,"record_ref":record
            }))
            .unwrap(),
        );
        let check = json!({"watch_ref":watch,"record_ref":record,"sample":{"status":"current"},"disposition":"triggered"});
        let market = json!({"kind":"market_observation","sources":[origin],"checks":[check]});
        let direct = json!({"kind":"observation","sources":[origin],"watch_ref":watch});
        let result = |seq: u64, event: &serde_json::Value| -> FollowUp {
            serde_json::from_value(json!({
               "input_ref":Uuid::new_v4(),"message_ref":Uuid::new_v4(),"seq":seq,
               "received_at_ms":1,"queued_at_ms":2,"semantic_status":"processed",
               "delivery":"sent","text":"跟进","event":event
            }))
            .unwrap()
        };
        let mut batch = market.clone();
        batch["checks"] = json!([check, check]);
        page.follow_ups.push(result(5, &batch));
        page.follow_ups.push(result(6, &direct));
        let mut queued = result(7, &market);
        queued.delivery = "queued".into();
        page.follow_ups.push(queued);
        let mut missing = result(8, &market);
        missing.event.sources.clear();
        page.follow_ups.push(missing);
        for (key, value) in [
            ("disposition", json!("no_crossing")),
            ("watch_ref", json!(Uuid::new_v4())),
            ("record_ref", json!(null)),
        ] {
            let mut event = market.clone();
            event["checks"][0][key] = value;
            page.follow_ups.push(result(9, &event));
        }
        let mut panel = WatchPanel::default();
        let results = |p: &WatchPanel| {
            p.list_observation_results(source)
                .map(|item| item.seq)
                .collect::<Vec<_>>()
        };
        assert!(results(&panel).is_empty());
        panel.apply_read(Ok(page), Timestamp::now());
        assert_eq!(results(&panel), [5, 6]);
        assert_eq!(
            panel
                .list_observation_results(DialogueSource { seq: 5, ..source })
                .count(),
            0
        );
        panel.apply_read(
            Err(WatchReadError::Failed("offline".into())),
            Timestamp::now(),
        );
        assert!(results(&panel).is_empty());
        panel.read = ReadState::Idle;
        panel.remove_dialogue_sources(&[source.event_ref].into());
        assert!(results(&panel).is_empty());
        panel.revoke_access();
        assert!(results(&panel).is_empty());
    }
}
