use super::*;
use std::path::{Path, PathBuf};

const REPLY: &str = "# 风险复盘\n\n约 **712 美元**，见 *图表标注* 和 `risk.limit`。\n\n> 以原行情截止时间为准。\n\n1. 核对止损\n2. 记录滑点\n\n| 项目 | 说明 | 数值 |\n| --- | --- | ---: |\n| 风险 | 仅供讨论 | 712 |\n| 备注 | [资料](https://example.com/) | ~~750~~ |\n\n```text\nplan = reference_only\n```";
const QUESTION: &str = "按原图表语境复核这笔虚构交易的计划风险。";
const LATE_MATCH: &str = "深处目标";
const SOURCE: Uuid = Uuid::from_u128(90);
const RESEARCH: &str = r#"**收益率** $r_t = P_t / P_{t-1} - 1$，方差 $\sigma^2$，年化 12.50%。

$$\text{Sharpe} = \frac{\bar{r} - r_f}{\sigma_r} \times \sqrt{252}$$

$$\text{回撤} = 1 - \frac{P_t}{\max_{s \le t} P_s}$$

| 策略 | 年化收益 | 最大回撤 | 波动率 | Sharpe | 胜率 | 盈亏比 | 样本数 | 成本 | 尾部风险 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 合成 A | +12.50% | −10.20% | 11.10% | 1.05 | 54.00% | 1.25 | 252 | 5 bp | −2.14% |

```python
r = price.pct_change()
if ready:
    print(r.mean())
```

源码回退 $\unknown{r_t}$"#;

pub(crate) fn run_reading() {
    let output = PathBuf::from(std::env::args().nth(2).expect("new screenshot directory"));
    std::fs::create_dir(&output).unwrap();
    let narrow = std::env::args().any(|arg| arg == "--narrow");
    let research = std::env::args().any(|arg| arg == "--research");
    let viewport = if narrow {
        size(px(912.), px(624.))
    } else {
        size(px(1184.), px(784.))
    };
    Application::with_platform(gpui_platform::current_platform(true)).with_assets(Assets).run(move |cx| {
        ely_core::init(cx).unwrap();
        cx.text_system().add_fonts(vec![Cow::Borrowed(include_bytes!("../../../assets/Geist.ttf"))]).unwrap();
        crate::palette::init(Mode::Light, cx);
        Theme::update(cx, |theme| theme.font_family = "Geist".into());
        cx.set_global(Frame::default());
        cx.set_global(ReplayClipboard::default());
        let handle = cx.open_window(WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds::new(Point::default(), viewport))),
            show: false,
            focus: false,
            ..Default::default()
        }, |window, cx| cx.new(|cx| {
            let mut app = Desktop::empty(window, cx);
            app.add_session("合成会话 · 复盘".into(), super::super::SessionOrigin::Offline("reading-review"), window, cx);
            app.add_session("合成会话 · 草稿".into(), super::super::SessionOrigin::Offline("reading-draft"), window, cx);
            app.workspace.select_pane(Pane::Chat);
            let session = &mut app.sessions[0];
            session.conversation.merge(history_message(30, json!({"state":"no_reply"})));
            let long = format!("{REPLY}\n\n{}\n\n{LATE_MATCH}，仍属同一条回答。\n\n再次核对{LATE_MATCH}。", "\n\n这里是早期的分析记录，足够长才能验证段落的滚动定位。".repeat(26));
            let result = json!({"state":"reply", "text":if research { RESEARCH } else { &long }});
            let cutoff = 1_720_000_000_000;
            let mark = Annotation::Position(crate::annotation::Position {
                direction: crate::annotation::Direction::Long,
                start_ms: cutoff - 22 * crate::annotation::HOUR,
                end_ms: cutoff - 14 * crate::annotation::HOUR,
                entry: crate::annotation::Price::from_dollars(96_680),
                take_profit: crate::annotation::Price::from_dollars(97_050),
                stop_loss: crate::annotation::Price::from_dollars(96_495),
            });
            let discussion = Discussion::btc(cutoff, vec![mark]);
            let observation = session.conversation.begin_read();
            session.conversation.merge(Message::from_history(serde_json::from_value(json!({
                "session_ref":SESSION,"event_ref":SOURCE,"seq":90,"request_id":"reading-source",
                "text":QUESTION,"discussion":discussion,"result":{"state":"pending"},
            })).unwrap(), observation));
            let mut calls = tools("succeeded").as_array().unwrap().clone();
            calls.push(json!({"tool_call_ref":Uuid::from_u128(1101),"tool_name":"get_market_snapshot","label":"查询市场快照","status":"failed","started_at_ms":1730000000000_i64,"finished_at_ms":1730000000200_i64}));
            for (id, name, label) in [
                (1102, "tool_search", "查找研究方法与参数"),
                (1103, "read_study_analysis", "读取已保存的研究分析"),
                (1104, "read_study_analysis", "未经核对的标签"),
            ] {
                calls.push(json!({"tool_call_ref":Uuid::from_u128(id),"tool_name":name,"label":label,
                    "status":"succeeded","started_at_ms":1730000000300_i64,"finished_at_ms":1730000000400_i64}));
            }
            let observation = session.conversation.begin_read();
            let read = serde_json::from_value(json!({"schema_version":1,"kind":"result","event_ref":SOURCE,
                "state":"reply","text":result["text"],"progress":{"stage":"completed","tools":calls}})).unwrap();
            session.conversation.update_result("reading-source", SOURCE, crate::api::ResultRead::Found(read), crate::api::ResultProtocol::Progress, observation);
            session.conversation.scroll.set_follow_mode(FollowMode::Normal);
            session.conversation.scroll.scroll_to(ListOffset { item_ix: 1, offset_in_item: px(0.) });
            app.focus_composer(window, cx);
            app
        })).unwrap();
        cx.spawn(async move |cx| {
            // First layout may start the sidebar's 320 ms auto-collapse. Do not reuse
            // a tool's pre-collapse hitbox after the timeline has reflowed.
            if narrow {
                draw(handle.into(), cx);
                cx.background_executor().timer(Duration::from_millis(380)).await;
                draw(handle.into(), cx);
                draw(handle.into(), cx);
            }
            if research {
                replay_research(handle.into(), cx, &output, viewport).await;
            } else {
                replay_reading(handle, cx, &output, viewport).await;
            }
            std::process::exit(0);
        }).detach();
    });
}

pub(crate) fn run_discussion() {
    let output = PathBuf::from(std::env::args().nth(2).expect("new screenshot directory"));
    std::fs::create_dir(&output).unwrap();
    crate::launch::run(true, move |handle, cx| {
        cx.set_global(Frame::default());
        cx.spawn(async move |cx| {
            replay_discussion(handle, cx, &output).await;
            std::process::exit(0);
        })
        .detach();
    });
}

async fn replay_discussion(handle: WindowHandle<Desktop>, cx: &mut AsyncApp, output: &Path) {
    let window = handle.into();
    let source = "原来的回答。";
    let answer = "新分析只复核历史风险。";
    let draft = "普通输入保留";
    handle
        .update(cx, |app, _, cx| {
            assert!(app.sessions[0].remote.is_some() && app.sessions[1].remote.is_some());
            app.workspace.select_pane(Pane::Chat);
            cx.notify();
        })
        .unwrap();
    let original = wait_for_paint(window, cx, PaintedKind::Reply, source).await;
    let deadline = Instant::now() + Duration::from_secs(6);
    loop {
        if let Some(attachment) = handle
            .update(cx, |app, _, cx| app.sessions[0].draft_discussion(cx))
            .unwrap()
        {
            assert_eq!(attachment.instrument, "BTC");
            assert_eq!(attachment.annotations.len(), 1);
            break;
        }
        assert!(
            Instant::now() < deadline,
            "ordinary attachment did not load"
        );
        cx.background_executor()
            .timer(Duration::from_millis(20))
            .await;
    }
    key(window, cx, "cmd-l");
    type_text(window, cx, draft);
    let original = wait_for_paint(window, cx, PaintedKind::Reply, &original.text).await;
    hover(window, cx, original.bounds.center());
    let action = wait_for_paint(window, cx, PaintedKind::ChatControl, "再生成").await;
    click(window, cx, action.bounds.center());
    let confirm = wait_for_paint(window, cx, PaintedKind::ChatControl, "生成讨论草稿").await;
    click(window, cx, confirm.bounds.center());
    key(window, cx, "enter");
    type_text(window, cx, "补充核对滑点");
    key(window, cx, "cmd-enter");
    save_frame(window, cx, &output.join("01-edit.png"));
    let send = wait_for_paint(window, cx, PaintedKind::ChatControl, "重新回答").await;
    click(window, cx, send.bounds.center());
    let retry = wait_for_paint(window, cx, PaintedKind::ChatControl, "重试原发送").await;
    save_frame(window, cx, &output.join("02-retry.png"));
    handle
        .update(cx, |app, window, cx| {
            let original = &app.sessions[0];
            let state = original.continuity.online().unwrap();
            assert_eq!(state.data.pending.len(), 1);
            assert!(!state.data.has_pending_draft());
            assert!(
                state
                    .send_errors
                    .contains_key(&state.data.pending[0].request_id)
            );
            assert_eq!(original.field.read(cx).committed(), draft);
            app.select_session(1, window, cx);
            let other = &app.sessions[1];
            assert!(other.message_actions.draft_field().is_none());
            assert!(other.field.read(cx).committed().is_empty());
            app.select_session(0, window, cx);
            let restored = app.sessions[0]
                .message_actions
                .draft_field()
                .unwrap()
                .read(cx);
            assert!(restored.focus().is_focused(window));
            assert!(restored.committed().contains("补充核对滑点"));
            assert!(restored.committed().contains("水平线 94500"));
            assert!(!restored.committed().contains("start_ms"));
        })
        .unwrap();
    click(window, cx, retry.bounds.center());
    wait_for_paint(window, cx, PaintedKind::Reply, answer).await;
    save_frame(window, cx, &output.join("03-answer.png"));
    handle
        .update(cx, |app, _, cx| {
            let session = &app.sessions[0];
            assert!(session.continuity.online().unwrap().data.pending.is_empty());
            assert_eq!(session.field.read(cx).committed(), draft);
            let attachment = session.draft_discussion(cx).unwrap();
            assert_eq!(attachment.annotations.len(), 1);
            assert_eq!(session.conversation.messages.len(), 2);
            let original = &session.conversation.messages[0];
            let fresh = &session.conversation.messages[1];
            assert!(original.reply_document().unwrap().text.contains(source));
            assert!(fresh.reply_document().unwrap().text.contains(answer));
            assert!(fresh.discussion_only);
            assert_eq!(fresh.discussion, original.discussion);
            assert_ne!(fresh.discussion, Some(attachment));
        })
        .unwrap();
}

fn key(window: AnyWindowHandle, cx: &mut AsyncApp, key: &'static str) {
    window
        .update(cx, |_, window, cx| {
            window.dispatch_keystroke(Keystroke::parse(key).unwrap(), cx);
        })
        .unwrap();
}

fn type_text(window: AnyWindowHandle, cx: &mut AsyncApp, text: &str) {
    window
        .update(cx, |_, window, cx| {
            assert!(window.dispatch_keystroke(
                Keystroke {
                    key: "a".into(),
                    key_char: Some(text.into()),
                    modifiers: Modifiers::default()
                },
                cx
            ));
        })
        .unwrap();
}

fn hover(window: AnyWindowHandle, cx: &mut AsyncApp, position: Point<Pixels>) {
    window
        .update(cx, |_, window, cx| {
            window.dispatch_event(
                PlatformInput::MouseMove(MouseMoveEvent {
                    position,
                    ..Default::default()
                }),
                cx,
            );
        })
        .unwrap();
}

fn shot(
    window: AnyWindowHandle,
    cx: &mut AsyncApp,
    output: &Path,
    name: &str,
    viewport: Size<Pixels>,
) {
    window
        .update(cx, |_, window, _| {
            assert_eq!(window.viewport_size(), viewport)
        })
        .unwrap();
    save_frame(window, cx, &output.join(format!("{name}.png")));
}

// The answer toolbar follows the body, including paragraphs longer than the viewport.
// Scroll the same timeline a reader would, and hover the painted action itself.
fn reveal_reply_footer(window: AnyWindowHandle, cx: &mut AsyncApp, viewport: Size<Pixels>) {
    let position = point(viewport.width * 0.36, px(208.));
    window
        .update(cx, |_, window, cx| {
            window.dispatch_event(
                PlatformInput::Scroll(ScrollEvent {
                    position,
                    delta: ScrollDelta::Pixels(point(px(0.), px(-8000.))),
                    ..Default::default()
                }),
                cx,
            );
        })
        .unwrap();
    draw(window, cx);
    hover(window, cx, position);
    draw(window, cx);
}

async fn replay_research(
    window: AnyWindowHandle,
    cx: &mut AsyncApp,
    output: &Path,
    viewport: Size<Pixels>,
) {
    let body = wait_for_paint(window, cx, PaintedKind::Reply, "收益率").await;
    hover(window, cx, body.bounds.origin + point(px(10.), px(8.)));
    shot(window, cx, output, "01-research", viewport);
    for fragment in ["Pₜ₋₁", "σ²", "√(252)", "回撤", r"$\unknown{r_t}$"] {
        assert!(body.text.contains(fragment), "{}", body.text);
    }
    window
        .update(cx, |_, window, cx| {
            window.dispatch_event(
                PlatformInput::Scroll(ScrollEvent {
                    position: body.bounds.origin + point(px(20.), px(15.)),
                    delta: ScrollDelta::Pixels(point(px(0.), px(-260.))),
                    ..Default::default()
                }),
                cx,
            );
        })
        .unwrap();
    draw(window, cx);
    let first = wait_for_paint(window, cx, PaintedKind::TableCell, "策略").await;
    shot(window, cx, output, "02-table", viewport);
    assert!(
        !draw(window, cx)
            .iter()
            .any(|p| p.kind == PaintedKind::TableCell && p.text.contains("尾部风险"))
    );
    window
        .update(cx, |_, window, cx| {
            window.dispatch_event(
                PlatformInput::Scroll(ScrollEvent {
                    position: first.bounds.center(),
                    delta: ScrollDelta::Pixels(point(px(-1000.), px(0.))),
                    ..Default::default()
                }),
                cx,
            );
        })
        .unwrap();
    draw(window, cx);
    shot(window, cx, output, "03-scroll", viewport);
    let last = wait_for_paint(window, cx, PaintedKind::TableCell, "尾部风险").await;
    assert_eq!(last.bounds.top(), first.bounds.top());
    assert!(last.bounds.right() <= body.bounds.right() + px(1.));
    let code = wait_for_paint(window, cx, PaintedKind::ChatControl, "复制代码").await;
    click(window, cx, code.bounds.center());
    cx.update(|cx| {
        assert_eq!(
            cx.global::<ReplayClipboard>().0,
            "r = price.pct_change()\nif ready:\n    print(r.mean())"
        )
    });
    reveal_reply_footer(window, cx, viewport);
    let copy = wait_for_paint(
        window,
        cx,
        PaintedKind::ChatControl,
        &format!("reply-actions-copy-{SOURCE}"),
    )
    .await;
    click(window, cx, copy.bounds.center());
    cx.update(|cx| assert_eq!(cx.global::<ReplayClipboard>().0, RESEARCH));
    println!(
        "research: raw Markdown, code indentation, math, fallback and horizontal scroll passed"
    );
}

async fn replay_reading(
    handle: WindowHandle<Desktop>,
    cx: &mut AsyncApp,
    output: &Path,
    viewport: Size<Pixels>,
) {
    let window: AnyWindowHandle = handle.into();
    wait_for_paint(window, cx, PaintedKind::Reply, "风险复盘").await;
    let activity = wait_for_paint(
        window,
        cx,
        PaintedKind::Tool,
        "4 次工具调用 · 3 完成 · 1 异常",
    )
    .await;
    shot(window, cx, output, "01-markdown", viewport);
    let edit = wait_for_paint(
        window,
        cx,
        PaintedKind::ChatControl,
        &format!("question-actions-edit-{SOURCE}"),
    )
    .await;
    hover(window, cx, edit.bounds.center());
    shot(window, cx, output, "01-question-actions", viewport);
    click(window, cx, edit.bounds.center());
    wait_for_paint(window, cx, PaintedKind::ChatControl, "生成讨论草稿").await;
    key(window, cx, "escape");
    draw(window, cx);
    handle
        .update(cx, |app, _, cx| {
            let session = &app.sessions[0];
            assert!(session.message_actions.draft_field().is_none());
            assert!(session.field.read(cx).committed().is_empty());
            assert_eq!(session.conversation.messages.len(), 2);
        })
        .unwrap();
    let activity = wait_for_paint(window, cx, PaintedKind::Tool, &activity.text).await;
    click(window, cx, activity.bounds.center());
    wait_for_paint(window, cx, PaintedKind::Detail, "查询市场快照 · 失败").await;
    wait_for_paint(window, cx, PaintedKind::Detail, "查询 K 线 · 已完成").await;
    for label in [
        "查找研究方法与参数 · 已完成",
        "读取已保存的研究分析 · 已完成",
    ] {
        wait_for_paint(window, cx, PaintedKind::Detail, label).await;
    }
    let expanded = wait_for_paint(window, cx, PaintedKind::Tool, "4 次工具调用").await;
    shot(window, cx, output, "02-tool-group", viewport);
    click(window, cx, expanded.bounds.center());
    draw(window, cx);
    assert!(
        draw(window, cx)
            .iter()
            .all(|item| item.kind != PaintedKind::Detail)
    );

    let body = wait_for_paint(window, cx, PaintedKind::Reply, "风险复盘").await;
    select_text(window, cx, body.bounds);
    let selection = wait_for_paint(window, cx, PaintedKind::Selection, "风险").await;
    key(window, cx, "cmd-c");
    cx.update(|cx| {
        assert_eq!(
            cx.global::<ReplayClipboard>().0.as_str(),
            selection.text.as_ref()
        )
    });
    shot(window, cx, output, "03-selection", viewport);

    hover(window, cx, body.bounds.origin + point(px(10.), px(8.)));
    reveal_reply_footer(window, cx, viewport);
    let copy = wait_for_paint(
        window,
        cx,
        PaintedKind::ChatControl,
        &format!("reply-actions-copy-{SOURCE}"),
    )
    .await;
    click(window, cx, copy.bounds.center());
    cx.update(|cx| assert!(cx.global::<ReplayClipboard>().0.starts_with(REPLY)));
    wait_for_paint(window, cx, PaintedKind::ChatControl, "已复制原文").await;
    shot(window, cx, output, "03-copied", viewport);
    cx.background_executor()
        .timer(Duration::from_millis(1650))
        .await;
    assert!(
        !draw(window, cx)
            .iter()
            .any(|item| item.kind == PaintedKind::ChatControl && item.text.contains("已复制原文"))
    );
    shot(window, cx, output, "03-reset", viewport);
    key(window, cx, "cmd-l");
    draw(window, cx);
    handle
        .update(cx, |app, window, cx| {
            assert!(
                app.sessions[0].field.read(cx).focus().is_focused(window),
                "Cmd+L focuses the composer"
            );
        })
        .unwrap();
    type_text(window, cx, "原草稿保留");
    reveal_reply_footer(window, cx, viewport);
    let quote = wait_for_paint(
        window,
        cx,
        PaintedKind::ChatControl,
        &format!("reply-actions-quote-{SOURCE}"),
    )
    .await;
    click(window, cx, quote.bounds.center());
    draw(window, cx);
    let original = handle
        .update(cx, |app, window, cx| {
            let field = app.sessions[0].field.read(cx);
            assert!(field.focus().is_focused(window));
            assert_eq!(field.committed(), "原草稿保留");
            assert_eq!(app.sessions[0].http_quotes()[0].event_ref, SOURCE);
            let mut outbound = field.committed().to_owned();
            app.sessions[0].append_http_quotes(&mut outbound).unwrap();
            assert!(outbound.starts_with("原草稿保留\n\n> 引用"));
            field.committed().to_owned()
        })
        .unwrap();
    shot(window, cx, output, "04-quote", viewport);
    // The quote grows the composer, so locate the message controls again.
    reveal_reply_footer(window, cx, viewport);
    let regenerate = wait_for_paint(window, cx, PaintedKind::ChatControl, "再生成").await;
    click(window, cx, regenerate.bounds.center());
    let confirm = wait_for_paint(window, cx, PaintedKind::ChatControl, "生成讨论草稿").await;
    shot(window, cx, output, "05-confirm", viewport);
    handle
        .update(cx, |app, _, _| {
            assert!(app.sessions[0].message_actions.draft_field().is_none())
        })
        .unwrap();
    click(window, cx, confirm.bounds.center());
    draw(window, cx);
    handle
        .update(cx, |app, window, cx| {
            let session = &app.sessions[0];
            let draft = session.message_actions.draft_field().unwrap().read(cx);
            assert!(draft.focus().is_focused(window));
            assert!(draft.committed().contains(QUESTION));
            assert!(draft.committed().contains("行情截止"));
            assert_eq!(session.field.read(cx).committed(), original);
        })
        .unwrap();
    key(window, cx, "enter");
    type_text(window, cx, "回放中编辑过的仅讨论草稿");
    key(window, cx, "cmd-enter");
    handle
        .update(cx, |app, window, cx| {
            assert_eq!(app.sessions[0].conversation.messages.len(), 2);
            app.select_session(1, window, cx);
            assert!(app.sessions[1].message_actions.draft_field().is_none());
            app.select_session(0, window, cx);
            let session = &app.sessions[0];
            assert_eq!(session.field.read(cx).committed(), original);
            let draft = session.message_actions.draft_field().unwrap().read(cx);
            assert!(draft.committed().contains("回放中编辑过"));
            assert!(draft.focus().is_focused(window));
        })
        .unwrap();
    shot(window, cx, output, "06-discussion-draft", viewport);
    let close = wait_for_paint(window, cx, PaintedKind::ChatControl, "关闭").await;
    click(window, cx, close.bounds.center());
    draw(window, cx);

    key(window, cx, "cmd-f");
    draw(window, cx);
    type_text(window, cx, LATE_MATCH);
    for _ in 0..4 {
        draw(window, cx);
        cx.background_executor()
            .timer(Duration::from_millis(10))
            .await;
    }
    let active_match = |cx: &mut AsyncApp| {
        handle
            .update(cx, |app, _, _| {
                app.sessions[0]
                    .find
                    .marks(SOURCE, find::Part::Reply, 1)
                    .active
                    .unwrap()
            })
            .unwrap()
    };
    let first_match = active_match(cx);
    key(window, cx, "enter");
    draw(window, cx);
    assert!(active_match(cx).start > first_match.start);
    key(window, cx, "shift-enter");
    draw(window, cx);
    assert_eq!(active_match(cx), first_match);
    let scroll = read_scroll(handle, cx);
    assert_eq!(scroll.logical_scroll_top().item_ix, 1);
    assert!(
        scroll.logical_scroll_top().offset_in_item > px(400.),
        "match must reveal the original paragraph inside the long row: {:?}",
        scroll.logical_scroll_top()
    );
    shot(window, cx, output, "07-find-deep-match", viewport);
    handle
        .update(cx, |app, _, cx| {
            let session = &mut app.sessions[0];
            session
                .conversation
                .merge(history_message(12, json!({"state":"no_reply"})));
            app.invalidate_timeline(0, cx);
            cx.notify();
        })
        .unwrap();
    draw(window, cx);
    assert_eq!(scroll.logical_scroll_top().item_ix, 2);
    handle
        .update(cx, |app, window, cx| {
            let session = &app.sessions[0];
            assert!(
                session
                    .find
                    .marks(SOURCE, find::Part::Reply, 2)
                    .active
                    .is_some()
            );
            assert_eq!(session.field.read(cx).committed(), original);
            app.select_session(1, window, cx);
            assert!(app.sessions[1].field.read(cx).committed().is_empty());
            assert!(!app.sessions[1].find.open);
            app.select_session(0, window, cx);
            assert!(
                app.sessions[0]
                    .find
                    .field
                    .read(cx)
                    .focus()
                    .is_focused(window)
            );
        })
        .unwrap();
    draw(window, cx);
    key(window, cx, "escape");
    for id in ["workspace-more", "question-history"] {
        draw(window, cx);
        window
            .update(cx, |_, window, cx| {
                crate::window_replay::click_button(id, 1, window, cx)
            })
            .unwrap();
        cx.background_executor()
            .timer(Duration::from_millis(200))
            .await;
    }
    let latest = wait_for_paint(window, cx, PaintedKind::ChatControl, "跳到这条问题").await;
    click(window, cx, latest.bounds.center());
    draw(window, cx);
    assert_eq!(scroll.logical_scroll_top().offset_in_item, px(0.));
    handle
        .update(cx, |app, _, _| assert!(app.is_question_target(0, SOURCE)))
        .unwrap();
    shot(window, cx, output, "08-question-jump", viewport);

    handle
        .update(cx, |app, _, cx| {
            assert_eq!(app.sessions[0].field.read(cx).committed(), original);
            assert_eq!(app.sessions[0].conversation.messages.len(), 3);
        })
        .unwrap();
    handle
        .update(cx, |app, window, cx| app.select_session(1, window, cx))
        .unwrap();
    draw(window, cx);
    key(window, cx, "cmd-l");
    draw(window, cx);
    let one_line_height = wait_for_paint(window, cx, PaintedKind::Composer, "")
        .await
        .bounds
        .size
        .height;
    type_text(window, cx, "第一行");
    for line in ["第二行", "第三行", "第四行"] {
        key(window, cx, "shift-enter");
        draw(window, cx);
        type_text(window, cx, line);
    }
    let multiline_height = wait_for_paint(window, cx, PaintedKind::Composer, "")
        .await
        .bounds
        .size
        .height;
    // Two reserved lines, then one extra 17 pt row per line.
    assert_eq!(multiline_height, one_line_height + px(34.));
    handle
        .update(cx, |app, _, cx| {
            assert_eq!(
                app.sessions[1].field.read(cx).committed(),
                "第一行\n第二行\n第三行\n第四行"
            );
            assert!(app.sessions[1].conversation.messages.is_empty());
        })
        .unwrap();
    shot(window, cx, output, "09-multiline-composer", viewport);
    key(window, cx, "enter");
    draw(window, cx);
    handle
        .update(cx, |app, _, cx| {
            assert_eq!(app.sessions[1].conversation.messages.len(), 1);
            assert!(app.sessions[1].field.read(cx).committed().is_empty());
            assert_eq!(app.sessions[0].field.read(cx).committed(), original);
        })
        .unwrap();
    let cleared_height = wait_for_paint(window, cx, PaintedKind::Composer, "")
        .await
        .bounds
        .size
        .height;
    assert_eq!(cleared_height, one_line_height);
    // The replay exits the process directly. Persist the final revisions just
    // as the window-close hook does before reopening this workspace.
    handle
        .update(cx, |app, _, cx| app.flush_drafts(cx))
        .unwrap();
    println!(
        "verified native Markdown, selection and copy payloads, hover actions, tool grouping, draft and focus isolation, search navigation, prepend anchor, history jump, and composer resizing at {viewport:?}"
    );
}
