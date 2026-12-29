use super::{Desktop, Palette, Watch, button};
use crate::api::{DialogueSource, watch::SubmittedLine};
use gpui::*;
use uuid::Uuid;

pub(super) fn line_button(
    p: &'static Palette,
    watch: &Watch,
    index: usize,
    desktop: &Entity<Desktop>,
    reminder: Option<Uuid>,
) -> Option<Stateful<Div>> {
    let source = watch.origin?;
    let title = match watch.submitted_line()? {
        SubmittedLine::Horizontal(line) => {
            let arrow = match line.direction.as_str() {
                "down" => "↓",
                "up" => "↑",
                _ => return None,
            };
            format!(
                "回看原图 · {} {} 买一{arrow}{}",
                line.instrument, line.interval, line.price
            )
        }
        SubmittedLine::Trend(line) => format!(
            "回看原图 · {} {} 趋势线 #{}",
            line.instrument,
            line.interval,
            line.annotation_index.checked_add(1)?
        ),
    };
    let watch = watch.watch_ref;
    let id = match reminder {
        Some(message) => format!("reminder-line-{message}-{watch}"),
        None => format!("watch-line-{watch}"),
    };
    let desktop = desktop.clone();
    Some(
        button(p, id, false)
            .text_color(rgb(p.accent))
            .child(title)
            .on_click(move |_, window, cx| {
                desktop.update(cx, |app, cx| {
                    app.open_dialogue_source(index, source, Some(watch), window, cx);
                });
            }),
    )
}

impl super::WatchPanel {
    pub(in crate::desktop) fn original_line(
        &self,
        watch: Uuid,
        source: DialogueSource,
    ) -> Option<SubmittedLine> {
        self.last
            .as_ref()?
            .1
            .watches
            .iter()
            .find(|w| w.watch_ref == watch && w.origin == Some(source))?
            .submitted_line()
    }
}

impl Desktop {
    pub(in crate::desktop) fn open_watch_snapshot(
        &mut self,
        index: usize,
        watch: Uuid,
        source: DialogueSource,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.current != index || !self.is_question_target(index, source.event_ref) {
            return;
        }
        let session = &self.sessions[index];
        if !session.ready || session.watch.open || session.conversation.source_jump.is_some() {
            return;
        }
        let Some(line) = session.watch.original_line(watch, source) else {
            return;
        };
        let Some((row, discussion)) =
            session
                .conversation
                .messages
                .iter()
                .enumerate()
                .find_map(|(row, message)| {
                    let id = message.identity.as_ref()?;
                    if id.event_ref != source.event_ref || id.seq != source.seq {
                        return None;
                    }
                    let discussion = message.discussion.as_ref()?;
                    line.matches(discussion).then_some((row, discussion))
                })
        else {
            return;
        };
        self.open_sourced_snapshot(
            index,
            crate::desktop::SnapshotOrigin::Linked(
                row,
                crate::desktop::HistoryLink::Watch(watch, source, line.clone()),
            ),
            discussion.clone(),
            line.annotation_index(),
            window,
            cx,
        );
    }
}

#[cfg(test)]
mod tests {
    use crate::api::{Discussion, watch::WatchLine};
    use serde_json::json;

    #[test]
    fn trend_link_uses_the_submitted_interval_and_both_original_anchors() {
        let event = uuid::Uuid::new_v4();
        let annotation = json!({"kind":"trend_line","start_ms":1000,"end_ms":5000,
            "start_price":"48581","end_price":"48593"});
        let payload = json!({"watch_ref":uuid::Uuid::new_v4(),"revision":5,"kind":"observation",
            "status":"completed","trigger":"chart_retest","origin":{"event_ref":event,"seq":4},
            "trend_line":{"instrument":"BTC","interval":"1h","event_ref":event,
                "annotation_index":0,"as_of_ms":7200000,"annotation":annotation},
            "trigger_details":{"kind":"chart_retest","instrument":"BTC","interval":"15m",
                "direction":"up","line":{"event_ref":event,"annotation_index":0}}});
        let watch: super::Watch = serde_json::from_value(payload.clone()).unwrap();
        let source = watch.submitted_line().unwrap();
        let original = Discussion::btc(
            7200000,
            serde_json::from_value(json!([annotation])).unwrap(),
        );
        assert!(source.matches(&original));
        for (field, value) in [
            ("start_ms", json!(999)),
            ("end_ms", json!(5001)),
            ("start_price", json!("48580")),
            ("end_price", json!("48594")),
        ] {
            let mut changed = annotation.clone();
            changed[field] = value;
            let wrong = Discussion::btc(7200000, serde_json::from_value(json!([changed])).unwrap());
            assert!(!source.matches(&wrong));
        }
        for (path, value) in [
            ("/origin", json!(null)),
            ("/origin/event_ref", json!(uuid::Uuid::new_v4())),
            ("/trigger_details/line/annotation_index", json!(1)),
            ("/trigger_details/instrument", json!("ETH")),
            ("/trigger", json!("price_cross")),
            ("/trend_line", json!(null)),
        ] {
            let mut invalid = payload.clone();
            *invalid.pointer_mut(path).unwrap() = value;
            let watch: super::Watch = serde_json::from_value(invalid).unwrap();
            assert!(watch.submitted_line().is_none(), "{path}");
        }
    }

    #[test]
    fn source_link_rechecks_the_exact_line_before_opening() {
        let mut line: WatchLine = serde_json::from_value(json!({"instrument":"BTC","interval":"1h",
            "annotation_index":1,"direction":"down","price":"48816","as_of_ms":7200000,"start_ms":3600000})).unwrap();
        let discussion = Discussion::btc(
            7200000,
            serde_json::from_value(json!([
                {"kind":"horizontal_line","price":"48641","start_ms":3600000},
                {"kind":"horizontal_line","price":"48816","start_ms":3600000}
            ]))
            .unwrap(),
        );
        assert!(line.matches(&discussion));
        line.annotation_index = 0;
        assert!(!line.matches(&discussion));
        line.annotation_index = 2;
        assert!(!line.matches(&discussion));
        line.annotation_index = 1;
        line.as_of_ms += 1;
        assert!(!line.matches(&discussion));
        line.as_of_ms -= 1;
        line.instrument = "ETH".into();
        assert!(!line.matches(&discussion));
    }
}
