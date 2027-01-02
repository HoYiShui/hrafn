macro_rules! window_button_probe {
    ($element:expr, $id:expr) => {{
        let id = $id.to_string();
        $element.on_children_prepainted(move |children, window, _| {
            crate::window_replay::record_button(&id, &children, window);
        })
    }};
}

macro_rules! window_plot_probe {
    ($plot:expr, $bounds:expr, $mark:expr, $located:expr) => {
        window_plot_probe!($plot, $bounds, $mark, $located, None)
    };
    ($plot:expr, $bounds:expr, $mark:expr, $located:expr, $line:expr) => {
        $plot.child(crate::window_replay::plot_probe($bounds, $mark, $located, $line))
    };
}

#[cfg(feature = "progress-replay")]
macro_rules! progress_replay {
    ({ $($enabled:tt)* } $(else { $($disabled:tt)* })?) => { $($enabled)* };
}
#[cfg(not(feature = "progress-replay"))]
macro_rules! progress_replay {
    ({ $($enabled:tt)* } $(else { $($disabled:tt)* })?) => { $($($disabled)*)? };
}

macro_rules! window_replay_fixture {
    (chart_probe, $item:item) => { $item };
    (inspect, $item:item) => { $item };
    ($desktop:ident, navigation) => {
        impl $desktop {
            pub(crate) fn assert_navigation_for_replay(&self, command: &str, window: &Window, cx: &App) {
                let (kind, detail) = command.split_once(',').unwrap();
                match kind {
                    "rows" => {
                        let names = self.visible_navigation_sessions(cx).into_iter()
                            .map(|index| self.navigation_title(index)).collect::<Vec<_>>();
                        assert_eq!(names.join("/"), detail, "visible navigation order");
                    }
                    "focus" => {
                        let focus = match detail {
                            "search" => self.navigation.query.read(cx).focus(),
                            "rename" => self.navigation.rename_field.read(cx).focus(),
                            "composer" => self.sessions[self.current].field.read(cx).focus(),
                            _ => panic!("unknown focus {detail}"),
                        };
                        assert!(focus.is_focused(window), "{detail} focus");
                    }
                    "active" => assert_eq!(self.navigation_title(self.current), detail),
                    "current-is-personal-main" => {
                        assert_eq!(self.personal == Some(self.current), detail.parse::<bool>().unwrap());
                    }
                    "personal-settings" => {
                        assert_eq!(self.settings_page == Some(settings::SettingsPage::PersonalHistory), detail.parse::<bool>().unwrap());
                    }
                    "title" => crate::window_replay::assert_navigation_title_for_tests(detail),
                    "title-at" => {
                        let (index, expected) = detail.split_once(',').unwrap();
                        assert_eq!(self.navigation_title(index.parse::<usize>().unwrap()), expected);
                    }
                    "draft" => assert_eq!(self.sessions[self.current].field.read(cx).committed(), detail),
                    "group" => {
                        let (name, group) = detail.split_once(',').unwrap();
                        let i = (0..self.sessions.len()).find(|&i| self.navigation_title(i) == name).unwrap();
                        assert_eq!(self.navigation_metadata(i).and_then(|entry| entry.group.as_deref()).unwrap_or(""), group);
                    }
                    "shown" | "offscreen" => {
                        let id = self.visible_navigation_sessions(cx).into_iter().find(|&i| self.navigation_title(i) == detail).unwrap();
                        let sections = self.build_navigation_sections(self.navigation.searching, cx);
                        let i = sections.scroll_item(id).expect("session in rendered list");
                        let scroll = if self.navigation.searching { &self.navigation.results_scroll } else { &self.navigation.scroll };
                        let row = scroll.bounds_for_item(i).expect("laid out navigation row");
                        let view = scroll.bounds();
                        let y = scroll.offset().y;
                        let covered = sections.sticky_header(scroll).map_or(px(0.), |(_, top, height)| top + height);
                        let fully_visible = row.top() + y >= view.top() + covered - px(1.) && row.bottom() + y <= view.bottom() + px(1.);
                        assert_eq!(fully_visible, kind == "shown", "row {detail}, {row:?}, {view:?}, {y:?}");
                    }
                    "sidebar" => assert_eq!(self.workspace.sidebar_visible(), detail == "visible"),
                    "chart-focus" => assert_eq!(self.workspace.is_chart_focused(), detail == "on"),
                    "status" => {
                        let (index, flags) = detail.split_once(',').unwrap();
                        let index = index.parse::<usize>().unwrap();
                        let session = &self.sessions[index];
                        let activity = session.navigation_activity;
                        let unread = if session.is_personal() { self.get_navigation_unread_count(index) } else { session.watch.unread_count() };
                        assert_eq!(format!("{},{},{}", activity.running, activity.awaiting_confirmation, unread), flags);
                    }
                    _ => panic!("unknown navigation assertion {command}"),
                }
                println!("nav,{command}: ok");
            }
        }
    };
    ($desktop:ident) => {
        impl $desktop {
            pub(crate) fn inspect_chart_for_replay(&self, window: &Window, cx: &App) {
                #[cfg(feature = "progress-replay")]
                let copied = cx.try_global::<crate::desktop::replay::ReplayClipboard>().map(|c| c.0.as_str());
                #[cfg(not(feature = "progress-replay"))]
                let copied: Option<&str> = None;
                #[cfg(feature = "progress-replay")]
                let memory = self.inspect_memory_for_replay(cx);
                #[cfg(not(feature = "progress-replay"))]
                let memory: Option<serde_json::Value> = None;
                let s = &self.sessions[self.current];
                let decision = self.inspect_decision_chart_for_replay();
                let visible = if let Some((_, chart)) = &decision {
                    *chart
                } else {
                    self.sample_replay_chart()
                        .or_else(|| self.trade_replay.as_ref().map(|replay| &replay.chart))
                        .or_else(|| s.visible_chart())
                };
                let chart = visible.map(|entity| {
                    let c = entity.read(cx);
                    #[allow(unused_mut)]
                    let mut state = serde_json::json!({
                        "sample_window": c.sample_window,
                        "instrument": c.instrument.label(),
                        "interval_ms": c.interval_ms,
                        "indicators": c.indicators,
                        "readings": c.indicator_series().last(),
                        "ema_group": c.last_ema_group(),
                        "last_close": c.bars.last().map(|bar| c.instrument.format_price(bar.close)),
                        "annotations": c.drawings.marks,
                        "history_original": c.history_original,
                        "hide_original": c.hide_original,
                        "hide_adjusted": c.hide_adjusted,
                        "history_mark": c.history,
                        "position_preview": match c.history.or_else(|| c.selected_preview(cx)) {
                            Some(crate::annotation::Annotation::Position(pos)) => Some((pos, pos.reward_risk_label())),
                            _ => None,
                        },
                        "fibonacci_start": c.has_fibonacci_start(),
                        "channel_baseline": c.has_channel_baseline(),
                        "drawing_error": c.drawing_error,
                        "fibonacci_levels": c.history.into_iter().chain(c.drawings.marks.iter().copied())
                            .filter_map(|mark| match mark {
                                crate::annotation::Annotation::Fibonacci(fib) => Some(fib.levels().map(|(ratio, price, _)| (ratio, price)).collect::<Vec<_>>()),
                                _ => None,
                            }).collect::<Vec<_>>(),
                        "discussion": s.draft_discussion(cx),
                        "agent_annotations": c.agent_marks.iter().map(|mark| mark.annotation).collect::<Vec<_>>(),
                        "as_of_ms": c.as_of_ms,
                        "bars": c.bars.len(),
                        "first_ms": c.bars.first().map(|b| b.time.as_millisecond()),
                        "last_ms": c.bars.last().map(|b| b.time.as_millisecond()),
                        "ordered": c.bars.windows(2).all(|p| p[0].time < p[1].time),
                        "visible": c.visible_range_ms(),
                        "manual_price_range": serde_json::to_value(c.preferences()).unwrap()["view"]["price"],
                        "forming": c.forming_candle().map(|b| (b.time.as_millisecond(), b.close, b.volume)),
                        "agent_marks": c.agent_marks.iter().map(|mark| (mark.drawing_ref, mark.revision, mark.selected)).collect::<Vec<_>>(),
                        "user_marks": c.drawings.marks.len(),
                        "user_selection": c.drawings.selected,
                        "presentations": (0..c.drawings.marks.len()).map(|i| (c.drawings.drawing_id(i), c.drawings.style(i))).collect::<Vec<_>>(),
                        "can_undo": c.can_undo(),
                        "can_redo": c.can_redo(),
                        "attachments": c.drawings.attached.len(),
                        "ema": c.show_ema,
                        "volume": c.show_volume,
                        "fills": c.fills.page.fills.iter().map(|f| (f.fill_ref, f.executed_at_ms, &f.price)).collect::<Vec<_>>(),
                        "selected_fill": c.fills.selected,
                        "fills_unavailable": c.fills.unavailable,
                    });
                    #[cfg(feature = "replay-gpu")]
                    {
                        state["axes"] = c.replay_axes();
                        state["cursor"] = c.cursor_reading_for_tests();
                        state["warmup"] = serde_json::json!(c.warmup.map(|warmup| warmup.label()));
                        state["warmup_loading"] = serde_json::json!(c.warmup_loading);
                    }
                    state
                });
                let reference = serde_json::json!({
                    "draft_reply_to": s.draft_reference(),
                    "pending_quotes": s.continuity.online().into_iter().flat_map(|state| &state.data.pending)
                        .filter(|pending| pending.message().reply_to.is_some())
                        .map(|pending| (pending.request_id, pending.rejection.is_some())).collect::<Vec<_>>(),
                    "reference_notice": s.conversation.reference.notice(),
                    "reference_controls": crate::window_replay::visible_controls("dialogue-reference-"),
                    "reference_targets": crate::window_replay::visible_controls("reference-target-"),
                    "forum_audience": crate::window_replay::visible_controls("forum-audience-"),
                    "chat_top": s.conversation.scroll.logical_scroll_top().item_ix,
                    "chat_offset": f32::from(s.conversation.scroll.logical_scroll_top().offset_in_item),
                });
                let mut state = serde_json::json!({
                    "initial_discovery": self.initial_discovery, "copied": copied,
                    "index": self.current, "ready": s.ready, "loading": s.market_loading,
                    "personal": self.personal, "active_scope": if s.is_personal() { "general" } else { &s.navigation_id },
                    "active_conversation": s.remote.as_ref().map(|(_, id)| id),
                    "pending_results": s.conversation.messages.iter().filter(|m| m.state.is_pending()).count(),
                    "history": s.history_chart.is_some(), "chart": chart,
                    "history_chart_error": s.history_chart.as_ref().and_then(|history| history.error.as_deref()),
                    "market_studies": s.remote.as_ref().is_some_and(|(c, _)| !c.personal && self.study_port == Some(c.port)),
                    "studies": s.studies.items, "study_pending": s.studies.pending.keys().collect::<Vec<_>>(),
                    "study_expanded": s.studies.expanded,
                    "study_offline": s.studies.offline, "study_notice": s.studies.notice,
                    "study_selected": s.studies.selected, "study_cited": s.studies.cited,
                    "study_link_notice": s.studies.link_notice,
                    "personal_study": self.replay_personal_study(),
                    "overview": s.overview.as_ref().map(|panel| panel.lines(self)), "memory": memory,
                    "study_target": s.studies.target, "study_controls": crate::window_replay::visible_controls("study-"),
                    "messages": s.conversation.messages.len(),
                    "telegram": s.conversation.messages.iter().filter(|m| m.is_telegram()).map(|m| m.id()).collect::<Vec<_>>(),
                    "history_error": s.history_error.is_some(),
                    "has_older": s.conversation.next_before.is_some(),
                    "disconnected": s.result_poll.disconnected,
                    "open_receipts": s.conversation.messages.iter().filter(|m| m.evidence_open && m.receipt_open).map(|m| m.id()).collect::<Vec<_>>(),
                    "dialogue_target": s.conversation.messages.iter().find(|m| self.is_question_target(self.current, m.id())).map(|m| m.id()),
                    "expanded_evidence": s.conversation.messages.iter().filter(|m| m.evidence_open).map(|m| {
                        serde_json::json!({"input": m.id(), "reply": m.evidence.reply_ref,
                            "memories": m.evidence.memories.iter().map(|record| (&record.state, record.revision, &record.quote)).collect::<Vec<_>>()})
                    }).collect::<Vec<_>>(),
                    "watch_unread": self.sessions.iter().map(|s| s.watch.unread_count()).collect::<Vec<_>>(),
                    "watch_open": s.watch.open,
                    "watch_controls": crate::window_replay::visible_controls("watch-"),
                    "watch_control_notice": s.watch.control_notice(),
                    "trade_replay": self.trade_replay.is_some(),
                    "workspace": self.workspace.preferences(),
                    "draft": s.field.read(cx).committed(),
                });
                state["browser_ready"] = (!crate::window_replay::visible_controls("browser-quote-selection").is_empty()).into();
                state["dialogue_only"] = s.navigation_activity.dialogue_only.into();
                state["reminder_controls"] = crate::window_replay::visible_controls("reminder-").into();
                state["snapshot_controls"] = crate::window_replay::visible_controls("snapshot-").into();
                state["review_controls"] = crate::window_replay::visible_controls("review-").into();
                state["agent_badges"] = crate::window_replay::visible_controls("agent-badge-").into();
                state["reference"] = reference;
                state["decision_chart"] = serde_json::json!(decision.map(|(state, _)| state));
                state["decision_controls"] = serde_json::json!(crate::window_replay::visible_controls("personal-review-link"));
                state["window_id"] = serde_json::json!(window.window_handle().window_id().as_u64());
                state["window_scale"] = serde_json::json!(window.scale_factor());
                state["window_active"] = window.is_window_active().into();
                state["workspace_follow"] = self.workspace_following().into();
                state["workspace_eligible"] = self.can_start_workspace_submission(self.current).into();
                state["dock_tab"] = format!("{:?}", self.dock_tab()).into();
                state["personal_today_visible"] = serde_json::json!(
                    crate::window_replay::visible_controls("personal-today")
                        .iter().any(|id| id == "personal-today")
                );
                #[cfg(feature = "replay-gpu")]
                {
                    let watch_close = s.history_chart.as_ref().and_then(|history| history.watch_close.as_ref());
                    let companion = if let Some(view) = watch_close {
                        Some(&view.companion)
                    } else if let Some(replay) = &self.trade_replay {
                        replay.companion_entity()
                    } else if s.history_chart.is_none() {
                        s.companion_chart(cx)
                    } else {
                        None
                    };
                    if let Some(companion) = companion {
                        let inspect = |entity: &Entity<crate::chart::Chart>| {
                            let chart = entity.read(cx);
                            serde_json::json!({
                                "interval_ms": chart.interval_ms, "instrument": chart.instrument.label(),
                                "as_of_ms": chart.as_of_ms, "last_closed_ms": chart.last_closed_ms(),
                                "forming": chart.forming_candle().is_some(),
                                "marks": chart.drawings.marks.len(), "attached": chart.drawings.attached.len(),
                                "pointer_ms": chart.linked_cursor.map(|(_, ms)| ms),
                                "located_ms": chart.located_close_ms.or(chart.located_time_ms),
                                "cursor": chart.cursor_reading_for_tests(),
                                "axes": chart.replay_axes(),
                                "editable": chart.can_edit_drawings,
                                "linked_notice": chart.linked_time_notice(),
                                "warmup": chart.warmup.map(|warmup| warmup.label()),
                                "warmup_loading": chart.warmup_loading,
                                "ema104": chart.last_ema_group().and_then(|values| values[3]),
                                "live_label": (!chart.replaying).then(|| s.market_chart_labels(chart).0).flatten(),
                                "visible": chart.visible_range_ms(), "points": chart.candle_points_for_tests(),
                            })
                        };
                        let key = if watch_close.is_some() { "watch_close_charts" } else { "pair" };
                        state[key] = serde_json::json!({"active": visible.map(inspect), "companion": inspect(companion)});
                    }
                }
                #[cfg(feature = "progress-replay")]
                {
                    state["today"] = s.today.replay_state();
                    state["expanded_watches"] = serde_json::json!(s.watch.inspect_expanded_watches_for_replay());
                    state["plan_view"] = serde_json::json!(self.inspect_plan_for_replay());
                    state["review_episode"] = serde_json::json!(self.inspect_episode_for_replay());
                    state["watch_today_source"] = serde_json::json!(s.watch.replay_today_source());
                }
                println!("CHART {state}");
            }

            pub(crate) fn seed_snapshot_for_replay(&mut self, cx: &mut Context<Self>) {
                let session = &mut self.sessions[0];
                assert!(
                    session.conversation.messages.is_empty(),
                    "start the fixture with an empty conversation"
                );
                session.conversation.insert_local(Message::local(
                    "回顾当时的入场计划。".into(),
                    Some(Discussion::btc(
                        1_735_689_600_000,
                        vec![crate::window_replay::MARK],
                    )),
                ));
                cx.notify();
            }

            pub(crate) fn seed_history_for_replay(&mut self, cx: &mut Context<Self>) {
                let session = &mut self.sessions[0];
                assert!(session.conversation.messages.is_empty());
                for i in 1..=20 {
                    let text = if i == 12 {
                        format!(
                            "第 {i} 条复盘。\n{}\n{}",
                            "价格回到区间以后，继续核对入场依据。".repeat(12),
                            "LongUnbrokenText".repeat(24)
                        )
                    } else {
                        format!("第 {i} 条复盘。记录区间与风险。")
                    };
                    let marks = if [8, 13, 17].contains(&i) {
                        vec![crate::window_replay::MARK]
                    } else {
                        vec![]
                    };
                    session.conversation.insert_local(Message::local(
                        text,
                        (!marks.is_empty()).then(|| Discussion::btc(1_735_689_600_000, marks)),
                    ));
                }
                cx.notify();
            }

            pub(crate) fn assert_replay_state(&self, command: &str, window: &Window, cx: &App) {
                let (kind, arguments) = command.split_once(',').unwrap();
                let (session, arguments) = arguments.split_once(',').unwrap();
                let session: usize = session.parse().unwrap();
                assert_eq!(self.current, session, "active session for {command}");
                let session = &self.sessions[session];
                match kind {
                    "counts" => {
                        let chart = session.chart.as_ref().expect("chart is loaded").read(cx);
                        let expected: Vec<usize> =
                            arguments.split(',').map(|n| n.parse().unwrap()).collect();
                        let actual = [
                            chart.drawings.marks.len(),
                            chart.drawings.attached.len(),
                            session.conversation.messages.len(),
                            session.conversation.messages.last().map_or(0, |m| {
                                m.discussion.as_ref().map_or(0, |d| d.annotations.len())
                            }),
                        ];
                        assert_eq!(
                            actual.as_slice(),
                            expected,
                            "drawings, attachments, messages, last sent attachments"
                        );
                    }
                    "preview" => {
                        let attachment::Attachment::Preview {name, confirmed, ..} = &session.attachment else {panic!("no attachment preview")};
                        assert_eq!(name,arguments);
                        assert!(confirmed.is_none());
                    }
                    "turn" => {
                        let row: usize = arguments.parse().unwrap();
                        let conversation = &session.conversation;
                        assert!(self.is_question_target(self.current, conversation.messages[row].id()), "wrong target for {command}");
                        let bounds = conversation.scroll.bounds_for_item(row).expect("target row laid out");
                        let viewport = conversation.scroll.viewport_bounds();
                        assert!(bounds.top() >= viewport.top() - px(1.) && bounds.top() < viewport.bottom(), "target question hidden {bounds:?} in {viewport:?}");
                    }
                    "editor" => {
                        let (mode, range) = arguments.split_once(',').unwrap();
                        let (min, max) = range.split_once(',').unwrap();
                        assert_eq!(session.composer_size.expanded, mode == "expanded");
                        let bounds = session.composer_size.viewport();
                        let height = f32::from(bounds.size.height);
                        assert!((min.parse::<f32>().unwrap()..=max.parse::<f32>().unwrap()).contains(&height), "editor height {height} for {command}");
                        assert!(bounds.top() >= px(60.) && bounds.bottom() < window.viewport_size().height - px(26.), "editor outside conversation {bounds:?}");
                        println!("editor actual height {height} at {}", f32::from(bounds.top()));
                    }
                    "editor-content" => {
                        let viewport = session.composer_size.viewport();
                        let field = session.field.read(cx);
                        let first = field.bounds_for(0).expect("first row laid out");
                        let last = field.bounds_for(field.text().len()).expect("last row laid out");
                        let contains = |row: Bounds<Pixels>| {
                            row.top() >= viewport.top() && row.bottom() <= viewport.bottom()
                        };
                        let visible = match arguments {
                            "head" => contains(first) && last.top() >= viewport.bottom(),
                            "tail" => contains(last) && first.bottom() <= viewport.top(),
                            "whole" => contains(first) && contains(last),
                            _ => panic!("unknown editor content assertion {arguments}"),
                        };
                        assert!(visible, "unexpected {arguments} rows {first:?} and {last:?} in {viewport:?}");
                    }
                    "draft" | "hidden-draft" => {
                        let (marked, text) = arguments.split_once(',').unwrap();
                        let field = session.field.read(cx);
                        assert_eq!(
                            field.edits().1,
                            marked == "marked",
                            "composition for {command}"
                        );
                        assert_eq!(field.text(), text);
                        assert_eq!(
                            field.focus().is_focused(window),
                            kind == "draft",
                            "composer focus for {command}"
                        );
                        if kind == "hidden-draft" {
                            assert!(
                                self.focus.is_focused(window),
                                "workspace focus for {command}"
                            );
                        }
                    }
                    "layout" => {
                        let width = window.viewport_size().width;
                        if matches!(arguments, "focused" | "hidden-chat") {
                            let focused = arguments == "focused";
                            assert_eq!(self.workspace.is_chart_focused(), focused);
                            assert_eq!(self.workspace.sidebar_visible(), !focused);
                            assert!(!self.workspace.is_composer_visible());
                            assert_eq!(self.workspace.layout(width), Layout::Single(Pane::Chart));
                            let sidebar = if focused { px(0.) } else { self.workspace.sidebar_width() };
                            let plot_left = sidebar + px(62.);
                            crate::window_replay::assert_plot_bounds(plot_left, width - px(16.));
                        } else {
                            let chart_width = px(arguments.parse::<f32>().unwrap());
                            assert!(!self.workspace.is_chart_focused());
                            assert!(self.workspace.sidebar_visible());
                            assert!(self.workspace.is_composer_visible());
                            assert_eq!(self.workspace.layout(width), Layout::Split { chart_width });
                            crate::window_replay::assert_plot_bounds(
                                width - chart_width + px(62.),
                                width - px(16.),
                            );
                        }
                    }
                    "discussion" => {
                        let (stage, detail) = arguments.split_once(',').unwrap();
                        match stage {
                            "draft" => crate::window_replay::assert_draft_discussion(
                                session.draft_discussion(cx).unwrap(),
                                detail,
                            ),
                            "sent" => {
                                let message = session.conversation.messages.last().unwrap();
                                assert_eq!(message.text.as_deref(), Some(detail));
                                crate::window_replay::assert_sent_discussion(
                                    message.discussion.as_ref().unwrap(),
                                );
                                assert!(session.draft_discussion(cx).is_none());
                            }
                            _ => panic!("expected draft or sent"),
                        }
                    }
                    "snapshot" => {
                        let expected = match arguments {
                            "current" => None,
                            "last" => Some(
                                session
                                    .conversation
                                    .messages
                                    .last()
                                    .unwrap()
                                    .discussion
                                    .as_ref()
                                    .unwrap()
                                    .annotations[0],
                            ),
                            "fixture" => Some(crate::window_replay::MARK),
                            _ => {
                                let index: usize = arguments
                                    .strip_prefix("last:")
                                    .expect("expected current, last, last:<index>, or fixture")
                                    .parse()
                                    .unwrap();
                                Some(
                                    session
                                        .conversation
                                        .messages
                                        .last()
                                        .unwrap()
                                        .discussion
                                        .as_ref()
                                        .unwrap()
                                        .annotations[index],
                                )
                            }
                        };
                        assert_eq!(
                            session.history_chart.as_ref().and_then(|h| h.mark),
                            expected,
                            "displayed snapshot for {command}"
                        );
                        if let Some(history) = &session.history_chart {
                            let snapshot = history.chart.as_ref().unwrap().read(cx);
                            assert_eq!(snapshot.history, expected);
                            assert_eq!(snapshot.as_of_ms, history.as_of_ms);
                            assert!(
                                snapshot.bars.last().unwrap().time.as_millisecond()
                                    + snapshot.interval_ms
                                    <= history.as_of_ms
                            );
                            if arguments.starts_with("last:") {
                                let sent = session
                                    .conversation
                                    .messages
                                    .last()
                                    .unwrap()
                                    .discussion
                                    .as_ref()
                                    .unwrap();
                                assert_eq!(snapshot.as_of_ms, sent.as_of_ms);
                                crate::window_replay::assert_painted_snapshot(history.mark.unwrap());
                            }
                        }
                        if arguments == "last" {
                            let chart = session.chart.as_ref().expect("chart is loaded").read(cx);
                            assert_ne!(
                                chart.drawings.marks[0],
                                expected.unwrap(),
                                "live annotation must be edited before opening history"
                            );
                        }
                    }
                    "sidebar" => {
                        let (visible, mode) = arguments.split_once(',').unwrap();
                        assert_eq!(
                            self.workspace.sidebar_visible(),
                            visible.parse::<bool>().unwrap()
                        );
                        let pane = match self.workspace.layout(window.viewport_size().width) {
                            Layout::Split { .. } => "split",
                            Layout::Single(Pane::Chart) => "chart",
                            Layout::Single(Pane::Chat) => "chat",
                        };
                        assert_eq!(pane, mode, "visible content for {command}");
                    }
                    "scroll" => crate::window_replay::assert_chat_anchor(
                        &session.conversation.scroll,
                        arguments,
                    ),
                    _ => panic!("unknown assertion {kind}"),
                }
                println!("PASS {command}");
            }
        }
    };
    ($desktop:ident, $message:ident, $status:ident) => {
        impl $desktop {
            pub(crate) fn inspect_chart_for_replay(&self, _: &Window, _: &App) {
                panic!("chart inspection requires the current desktop")
            }

            pub(crate) fn seed_snapshot_for_replay(&mut self, cx: &mut Context<Self>) {
                let session = &mut self.sessions[0];
                assert!(
                    session.messages.is_empty(),
                    "start the fixture with an empty conversation"
                );
                session.record_message(
                    $message {
                        text: "回顾当时的入场计划。".into(),
                        marks: vec![crate::window_replay::MARK],
                        status: $status::Local,
                    },
                    cx,
                );
                cx.notify();
            }

            pub(crate) fn seed_history_for_replay(&mut self, cx: &mut Context<Self>) {
                let session = &mut self.sessions[0];
                assert!(session.messages.is_empty());
                for i in 1..=20 {
                    let text = if i == 12 {
                        format!(
                            "第 {i} 条复盘。\n{}\n{}",
                            "价格回到区间以后，继续核对入场依据。".repeat(12),
                            "LongUnbrokenText".repeat(24)
                        )
                    } else {
                        format!("第 {i} 条复盘。记录区间与风险。")
                    };
                    let marks = if [8, 13, 17].contains(&i) {
                        vec![crate::window_replay::MARK]
                    } else {
                        vec![]
                    };
                    session.record_message(
                        $message {
                            text,
                            marks,
                            status: $status::Local,
                        },
                        cx,
                    );
                }
                cx.notify();
            }

            pub(crate) fn assert_replay_state(&self, command: &str, window: &Window, cx: &App) {
                let (kind, arguments) = command.split_once(',').unwrap();
                let (session, arguments) = arguments.split_once(',').unwrap();
                let session: usize = session.parse().unwrap();
                assert_eq!(self.current, session, "active session for {command}");
                let session = &self.sessions[session];
                let chart = session.chart.as_ref().unwrap().read(cx);
                match kind {
                    "counts" => {
                        let expected: Vec<usize> =
                            arguments.split(',').map(|n| n.parse().unwrap()).collect();
                        let actual = [
                            chart.drawings.marks.len(),
                            chart.drawings.attached.len(),
                            session.messages.len(),
                            session.messages.last().map_or(0, |m| m.marks.len()),
                        ];
                        assert_eq!(
                            actual.as_slice(),
                            expected,
                            "drawings, attachments, messages, last sent attachments"
                        );
                    }
                    "draft" => {
                        let (marked, text) = arguments.split_once(',').unwrap();
                        let field = session.field.read(cx);
                        assert_eq!(
                            field.edits().1,
                            marked == "marked",
                            "composition for {command}"
                        );
                        assert_eq!(field.text(), text);
                        assert!(
                            field.focus().is_focused(window),
                            "composer lost focus for {command}"
                        );
                    }
                    "snapshot" => {
                        let expected = match arguments {
                            "current" => None,
                            "last" => Some(session.messages.last().unwrap().marks[0]),
                            "fixture" => Some(crate::window_replay::MARK),
                            _ => panic!("expected current, last, or fixture"),
                        };
                        assert_eq!(chart.history, expected, "displayed snapshot for {command}");
                        if arguments == "last" {
                            assert_ne!(
                                chart.drawings.marks[0],
                                expected.unwrap(),
                                "live annotation must be edited before opening history"
                            );
                        }
                    }
                    "scroll" => {
                        crate::window_replay::assert_chat_anchor(&session.scroll, arguments)
                    }
                    _ => panic!("unknown assertion {kind}"),
                }
                println!("PASS {command}");
            }
        }
    };
}

const PREDICTION_SOURCE: &str = "gpui_replay";
#[cfg(not(test))]
const IS_REPLAY: bool = true;

use hrafn_client::annotation;
mod api;
mod chart;
mod desktop;
mod launch;
mod palette;
mod window_replay;

use core_graphics::{geometry::CGRect, window};
use gpui::*;
use objc2::{msg_send, runtime::AnyObject};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::path::Path;

fn capture(win: &Window, path: &Path) {
    let RawWindowHandle::AppKit(view) = HasWindowHandle::window_handle(win).unwrap().as_raw()
    else {
        panic!("expected AppKit")
    };
    // SAFETY: The borrowed GPUI window owns this live NSView on the main thread.
    let number: isize = unsafe {
        let view = &*view.ns_view.as_ptr().cast::<AnyObject>();
        let window: *mut AnyObject = msg_send![view, window];
        msg_send![window, windowNumber]
    };
    let image = window::create_image(
        CGRect::new(&Default::default(), &Default::default()),
        window::kCGWindowListOptionIncludingWindow,
        number.try_into().unwrap(),
        window::kCGWindowImageBoundsIgnoreFraming | window::kCGWindowImageBestResolution,
    )
    .expect("own window capture");
    assert_eq!(image.bits_per_pixel(), 32);
    let data = image.data();
    let mut pixels = Vec::new();
    for row in data.bytes().chunks_exact(image.bytes_per_row()) {
        for p in row[..image.width() * 4].as_chunks::<4>().0 {
            pixels.extend_from_slice(&[p[2], p[1], p[0], p[3]]);
        }
    }
    image::save_buffer(
        path,
        &pixels,
        image.width() as u32,
        image.height() as u32,
        image::ColorType::Rgba8,
    )
    .unwrap();
}

fn input(cmd: &str, window: &mut Window, cx: &mut App) -> Option<std::time::Instant> {
    if let Some(stroke) = cmd.strip_prefix("stroke,") {
        let keystroke = Keystroke::parse_with_os(stroke, OperatingSystem::Mac).unwrap();
        window.dispatch_keystroke(keystroke.clone(), cx);
        window.dispatch_event(PlatformInput::KeyUp(KeyUpEvent { keystroke }), cx);
        return None;
    }
    let mut args = cmd.split(',');
    let action = args.next().unwrap();
    let relative = matches!(action, "drag-by" | "up-by");
    let action = match action {
        "drag-by" => "drag",
        "up-by" => "up",
        action => action,
    };
    if action == "stroke" {
        let stroke = Keystroke::parse_with_os(args.next().unwrap(), OperatingSystem::Mac).unwrap();
        window.dispatch_event(
            PlatformInput::KeyDown(KeyDownEvent {
                keystroke: stroke,
                is_held: false,
                prefer_character_input: false,
            }),
            cx,
        );
        return None;
    }
    if matches!(action, "key" | "unhandled-key") {
        let handled = window.dispatch_keystroke(
            match args.next().unwrap() {
                "enter" => Keystroke::parse("enter").unwrap(),
                "shift-enter" => Keystroke::parse("shift-enter").unwrap(),
                "tab" => Keystroke::parse("tab").unwrap(),
                "cmd-a" => Keystroke::parse("cmd-a").unwrap(),
                "cmd-k" => Keystroke::parse("cmd-k").unwrap(),
                "cmd-f" => Keystroke::parse("cmd-f").unwrap(),
                "cmd-l" => Keystroke::parse("cmd-l").unwrap(),
                "escape" => Keystroke::parse("escape").unwrap(),
                "down" => Keystroke::parse("down").unwrap(),
                "up" => Keystroke::parse("up").unwrap(),
                "backspace" => Keystroke::parse("backspace").unwrap(),
                text => Keystroke {
                    key: "a".into(),
                    key_char: Some(text.into()),
                    modifiers: Modifiers::default(),
                },
            },
            cx,
        );
        assert_eq!(handled, action == "key", "key dispatch for {cmd}");
        return None;
    }
    let mut value = || args.next().unwrap().parse::<f32>().unwrap();
    let mut position = point(px(value()), px(value()));
    if relative {
        position += window.mouse_position();
    }
    let button = if action == "right" {
        MouseButton::Right
    } else {
        MouseButton::Left
    };
    if action == "file-enter" || action == "file-drop" {
        let event = if action == "file-enter" {
            let paths = ExternalPaths(args.map(std::path::PathBuf::from).collect());
            FileDropEvent::Entered { position, paths }
        } else {
            FileDropEvent::Submit { position }
        };
        window.dispatch_event(PlatformInput::FileDrop(event), cx);
        return None;
    }
    if action == "resize" {
        window.resize(size(position.x, position.y));
        return None;
    }
    if matches!(action, "scroll" | "hscroll" | "wheel") {
        let delta = value();
        let delta = match action {
            "hscroll" => ScrollDelta::Pixels(point(px(delta), px(0.))),
            "wheel" => ScrollDelta::Lines(point(0., delta)),
            _ => ScrollDelta::Pixels(point(px(0.), px(delta))),
        };
        window.dispatch_event(
            PlatformInput::Scroll(ScrollEvent {
                position,
                delta,
                ..Default::default()
            }),
            cx,
        );
        return None;
    }
    if action == "pinch" {
        window.dispatch_event(
            PlatformInput::Pinch(PinchEvent {
                position,
                delta: value(),
                ..Default::default()
            }),
            cx,
        );
        return None;
    }
    window.dispatch_event(
        PlatformInput::MouseMove(MouseMoveEvent {
            position,
            pressed_button: matches!(action, "drag" | "up").then_some(button),
            ..Default::default()
        }),
        cx,
    );
    let click_count = if action == "double" { 2 } else { 1 };
    let modifiers = Modifiers {
        shift: action == "shift-click",
        ..Default::default()
    };
    if matches!(
        action,
        "down" | "click" | "shift-click" | "double" | "right"
    ) {
        window.dispatch_event(
            PlatformInput::MouseDown(MouseDownEvent {
                button,
                position,
                click_count,
                modifiers,
                ..Default::default()
            }),
            cx,
        );
    }
    if matches!(action, "up" | "click" | "shift-click" | "double" | "right") {
        let event = PlatformInput::MouseUp(MouseUpEvent {
            button,
            position,
            click_count,
            modifiers,
        });
        let dispatched_at = std::time::Instant::now();
        window.dispatch_event(event, cx);
        return Some(dispatched_at);
    }
    None
}

fn main() {
    if let Err(error) = desktop::state_root() {
        eprintln!("Cannot start replay: {error}");
        std::process::exit(2);
    }
    if std::env::args().nth(1).as_deref() == Some("--discussion-replay") {
        #[cfg(all(feature = "progress-replay", feature = "replay-gpu"))]
        return desktop::replay::run_discussion();
        #[cfg(not(all(feature = "progress-replay", feature = "replay-gpu")))]
        panic!("--discussion-replay requires --features progress-replay,replay-gpu");
    }
    if std::env::args().nth(1).as_deref() == Some("--reading-replay") {
        #[cfg(all(feature = "progress-replay", feature = "replay-gpu"))]
        return desktop::replay::run_reading();
        #[cfg(not(all(feature = "progress-replay", feature = "replay-gpu")))]
        panic!("--reading-replay requires --features progress-replay,replay-gpu");
    }
    if std::env::args().nth(1).as_deref() == Some("--progress-replay") {
        #[cfg(feature = "progress-replay")]
        return desktop::replay::run();
        #[cfg(not(feature = "progress-replay"))]
        panic!("--progress-replay requires --features progress-replay");
    }
    let mut args = std::env::args().skip(1).peekable();
    let online = args.next_if(|arg| arg == "--watch").is_some();
    let gpu = args.next_if(|arg| arg == "--gpu").is_some();
    assert!(
        !gpu || cfg!(feature = "replay-gpu"),
        "--gpu requires --features replay-gpu"
    );
    assert!(
        online || std::env::var_os("HRAFN_DESKTOP_SESSIONS").is_none(),
        "use --watch with an isolated Core"
    );
    assert_eq!(
        std::env::var_os("API_AUTH_TOKEN").is_some(),
        online,
        "online replay requires the isolated Core credential"
    );
    let hidden = args.next_if(|arg| arg == "--hidden").is_some();
    assert!(!hidden || gpu, "--hidden requires --gpu");
    let output = std::path::PathBuf::from(args.next().expect("new screenshot directory"));
    std::fs::create_dir(&output).unwrap();
    // An external replay can wait for real HTTP events between commands without
    // sleeping on the UI thread or guessing a model's response time.
    let stdin = args.next_if(|arg| arg == "--stdin").map(|_| {
        use std::io::BufRead;
        let (tx, rx) = std::sync::mpsc::sync_channel(16);
        std::thread::spawn(move || {
            for line in std::io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        rx
    });
    launch::run(!hidden, move |desktop, cx| {
        #[cfg(feature = "progress-replay")]
        cx.set_global(desktop::replay::ReplayClipboard::default());
        let handle: AnyWindowHandle = desktop.into();
        cx.spawn(async move |cx| {
            loop {
                let command = if let Some(rx) = &stdin {
                    use std::sync::mpsc::TryRecvError;
                    match rx.try_recv() {
                        Ok(line) => line,
                        Err(TryRecvError::Disconnected) => break,
                        Err(TryRecvError::Empty) => {
                            cx.background_executor().timer(std::time::Duration::from_millis(20)).await;
                            continue;
                        }
                    }
                } else if let Some(arg) = args.next() {
                    arg
                } else {
                    break;
                };
                if let Some(ms) = command.strip_prefix("wait,") {
                    cx.background_executor().timer(std::time::Duration::from_millis(ms.parse().unwrap())).await;
                    continue;
                }
                if let Some(at) = command.strip_prefix("measure-drag,") {
                    assert!(!hidden, "drag timing requires a visible window");
                    let (x, y) = at.split_once(',').expect("measure-drag,x,y");
                    window_replay::measure_line_drag_for_tests(
                        handle, cx, &output, x.parse().unwrap(), y.parse().unwrap(),
                    ).await;
                    continue;
                }
                if let Some(mode) = command.strip_prefix("bench,") {
                    window_replay::benchmark(desktop, cx, mode, &output).await;
                    continue;
                }
                for _ in 0..2 {
                    window_replay::prepare_frame(handle, cx, gpu).await;
                }
                if let Some(id) = command.strip_prefix("button,") {
                    handle.update(cx, |_, w, cx| window_replay::click_button(id, 1, w, cx)).unwrap();
                    continue;
                }
                if let Some(id) = command.strip_prefix("repeat-button,") {
                    handle.update(cx, |_, w, cx| window_replay::click_button(id, 2, w, cx)).unwrap();
                    continue;
                }
                if let Some(args) = command.strip_prefix("pointer-at,") {
                    let (event, prefix) = args.split_once(',').unwrap();
                    assert!(matches!(event, "right" | "down" | "drag" | "up" | "move"));
                    let id = if prefix.starts_with("session-section-") {
                        let matches = window_replay::visible_controls(prefix);
                        assert_eq!(matches.len(), 1, "expected one painted header matching {prefix}");
                        matches.into_iter().next().unwrap()
                    } else {
                        prefix.to_owned()
                    };
                    let at = window_replay::control_center(&id);
                    let action = format!("{event},{},{}", f32::from(at.x), f32::from(at.y));
                    handle.update(cx, |_, w, cx| { input(&action, w, cx); }).unwrap();
                    continue;
                }
                if let Some(args) = command.strip_prefix("scroll-at,") {
                    let [id, axis, delta] = args.split(',').collect::<Vec<_>>().try_into().unwrap();
                    assert!(matches!(axis, "scroll" | "hscroll"));
                    let at = window_replay::control_center(id);
                    let action = format!("{axis},{},{},{delta}", f32::from(at.x), f32::from(at.y));
                    handle.update(cx, |_, w, cx| { input(&action, w, cx); }).unwrap();
                    continue;
                }
                if let Some(id) = command.strip_prefix("no-button,") {
                    window_replay::assert_button_absent_for_tests(id);
                    continue;
                }
                if let Some(id) = command.strip_prefix("has-button,") {
                    assert!(window_replay::visible_controls(id).iter().any(|control| control == id), "Missing visible button {id}");
                    continue;
                }
                if let Some(mode) = command.strip_prefix("reduce-motion,") {
                    let reduced = match mode {
                        "on" => true,
                        "off" => false,
                        _ => panic!("{command}"),
                    };
                    cx.update(|cx| cx.set_reduce_motion(reduced));
                    continue;
                }
                if matches!(command.as_str(), "select-web-page" | "assert-web-hidden" | "assert-web-visible") {
                    use objc2::rc::Retained;
                    use objc2_app_kit::NSView;
                    use objc2_web_kit::WKWebView;
                    let page = handle.update(cx, |_, window, _| {
                        let RawWindowHandle::AppKit(raw) = HasWindowHandle::window_handle(window).unwrap().as_raw() else { unreachable!() };
                        // The current GPUI host owns the native subviews on the main thread.
                        let host = unsafe { Retained::<NSView>::retain(raw.ns_view.as_ptr().cast()) }.unwrap();
                        let mut visible = None;
                        let responder = host.window().unwrap().firstResponder();
                        for page in host.subviews().iter().filter_map(|view| view.downcast::<WKWebView>().ok()) {
                            let center = page.frame().mid();
                            // The live window owns the host hierarchy throughout this main-thread update.
                            let parent = unsafe { host.superview() };
                            let hit = host.hitTest(host.convertPoint_toView(center, parent.as_deref()));
                            assert_eq!(hit.is_some_and(|view| view.isDescendantOf(&page)), !page.isHidden(), "WebKit hit test");
                            if page.isHidden() {
                                assert!(!responder.as_ref().and_then(|r| r.downcast_ref::<NSView>())
                                    .is_some_and(|view| view.isDescendantOf(&page)), "hidden web page retained focus");
                            } else {
                                assert!(visible.replace(page).is_none(), "multiple visible web pages");
                            }
                        }
                        assert_eq!(visible.is_some(), command != "assert-web-hidden", "{command}");
                        visible
                    }).unwrap();
                    if command != "select-web-page" {
                        continue;
                    }
                    let page = page.unwrap();
                    assert!(page.window().unwrap().makeFirstResponder(Some(&page)));
                    // Send the same AppKit selection action as Command-A to the visible WKWebView.
                    unsafe { let _: () = msg_send![&*page, selectAll: std::ptr::null::<AnyObject>()]; }
                    continue;
                }
                if command == "inspect-chart" {
                    desktop.update(cx, |app, window, cx| app.inspect_chart_for_replay(window, cx)).unwrap();
                    continue;
                }
                if let Some(assertion) = command.strip_prefix("nav,") {
                    desktop.update(cx, |app, window, cx| app.assert_navigation_for_replay(assertion, window, cx)).unwrap();
                    continue;
                }
                #[cfg(feature = "replay-gpu")]
                if let Some(assertion) = command.strip_prefix("appearance,") {
                    let fields: Vec<_> = assertion.split(',').collect();
                    let [choice, mode, open] = fields.as_slice() else { panic!("{command}") };
                    desktop.update(cx, |app, window, cx| {
                        app.assert_appearance_for_tests(choice, mode, open.parse().unwrap(), window, cx);
                    }).unwrap();
                    println!("PASS {command}");
                    continue;
                }
                #[cfg(feature = "replay-gpu")]
                if let Some(mode) = command.strip_prefix("native-appearance,") {
                    let appearance = match mode {
                        "light" => Some(WindowAppearance::Light),
                        "dark" => Some(WindowAppearance::Dark),
                        "system" => None,
                        _ => panic!("{command}"),
                    };
                    // Change only the replay application's native appearance to exercise the observer.
                    cx.update(|cx| cx.set_window_appearance(appearance));
                    continue;
                }
                if let Some(assertion) = command.strip_prefix("assert,") {
                    desktop.update(cx, |app, window, cx| app.assert_replay_state(assertion, window, cx)).unwrap();
                    continue;
                }
                if matches!(command.as_str(), "seed" | "seed-history") {
                    desktop.update(cx, |app, _, cx| {
                        if command == "seed" {
                            app.seed_snapshot_for_replay(cx);
                        } else {
                            app.seed_history_for_replay(cx);
                        }
                    }).unwrap();
                    continue;
                }
                if let Some((action,text))=command.split_once(',').filter(|(a,_)|matches!(*a,"mark"|"commit")) {
                    use objc2_foundation::{NSRange,NSString,NSNotFound};
                    let view=handle.update(cx,|_,w,_| {
                        let RawWindowHandle::AppKit(h)=HasWindowHandle::window_handle(w).unwrap().as_raw() else {unreachable!()};
                        // SAFETY: Retain GPUI's NSView until the following synchronous IME callback returns.
                        unsafe {objc2::rc::Retained::<AnyObject>::retain(h.ns_view.as_ptr().cast()).unwrap()}
                    }).unwrap();
                    let replacement=NSRange::new(NSNotFound as usize,0);
                    let selected=NSRange::new(text.encode_utf16().count(),0);
                    let value=NSString::from_str(text);
                    // SAFETY: GPUI's AppKit view implements NSTextInputClient. Call outside the GPUI update.
                    unsafe {
                        if action=="mark" { let _:()=msg_send![&*view,setMarkedText:&*value,selectedRange:selected,replacementRange:replacement]; }
                        else { let _:()=msg_send![&*view,insertText:&*value,replacementRange:replacement]; }
                    }
                    continue;
                }
                if let Some(name) = command.strip_prefix("shot,") {
                    let path = output.join(format!("{name}.png"));
                    #[cfg(feature = "replay-gpu")]
                    if gpu {
                        window_replay::save_gpu_frame(handle, cx, path).await;
                        continue;
                    }
                    handle.update(cx, |_, w, _| capture(w, &path)).unwrap();
                } else {
                    handle.update(cx, |_, w, cx| input(&command, w, cx)).unwrap();
                }
            }
            cx.update(|cx|cx.quit());
        }).detach();
    });
}
