use super::{Desktop, RecordId, WatchPanel, button, format_ms, metadata, row};
use crate::{api::watch::EpisodeRecap, palette::Palette};
use gpui::prelude::FluentBuilder;
use gpui::*;
use uuid::Uuid;

pub(super) fn episode_link(
    p: &'static Palette,
    watch: Uuid,
    episode: Uuid,
    session: usize,
    desktop: &Entity<Desktop>,
) -> impl IntoElement + use<> {
    let desktop = desktop.clone();
    let id = format!("watch-episode-{watch}");
    let link = button(p, id.clone(), false)
        .h(px(27.))
        .text_size(px(12.))
        .text_color(rgb(p.accent))
        .child("查看关联轮次")
        .on_click(move |_, _, cx| {
            desktop.update(cx, |app, cx| {
                if app.current != session {
                    return;
                }
                let panel = &mut app.sessions[session].watch;
                let key = RecordId::Episode(episode);
                if let Some(row) = panel.last.as_ref().and_then(|(_, snapshot)| {
                    super::record_ids(snapshot).position(|entry| entry == key)
                }) {
                    panel.expanded.insert(key);
                    panel.scroll.remeasure_items(row..row + 1);
                    panel.scroll.scroll_to(ListOffset {
                        item_ix: row,
                        offset_in_item: px(0.),
                    });
                    cx.notify();
                }
            });
        });
    link
}

pub(super) fn render_episode(
    panel: &WatchPanel,
    episode: &EpisodeRecap,
    row_index: usize,
    session: usize,
    desktop: &Entity<Desktop>,
    p: &'static Palette,
    cx: &App,
) -> Div {
    let key = RecordId::Episode(episode.episode_ref);
    let expanded = panel.expanded.contains(&key);
    let status = match episode.recap.state.as_str() {
        "recap_available" => "复盘可读",
        "recap_pending" => "复盘生成中",
        _ if episode.finished_at_ms.is_none() => "轮次进行中",
        _ => "复盘暂不可用",
    };
    let target = desktop.clone();
    let id = format!("episode-recap-{}", episode.episode_ref);
    let toggle = button(p, id.clone(), false)
        .role(Role::Button)
        .aria_expanded(expanded)
        .text_color(rgb(p.accent))
        .child(if expanded { "▾" } else { "▸" })
        .child(status)
        .on_click(move |_, _, cx| {
            target.update(cx, |app, cx| {
                app.sessions[session]
                    .watch
                    .toggle_record_details(key, row_index);
                cx.notify();
            });
        });
    let start = format_ms(episode.started_at_ms);
    let times = episode.finished_at_ms.map_or_else(
        || format!("{start} 开始"),
        |end| format!("{start} → {}", format_ms(end)),
    );
    div()
        .w_full()
        .p(px(14.))
        .border_t_1()
        .border_color(rgb(p.border))
        .child(
            row()
                .justify_between()
                .child(metadata(p, "交易轮次"))
                .child(toggle),
        )
        .child(metadata(p, times))
        .when(expanded, |entry| {
            let timestamp = episode
                .replay
                .as_ref()
                .filter(|fill| {
                    desktop
                        .read(cx)
                        .can_replay_episode_fill(fill.fill_ref, fill.executed_at_ms, cx)
                })
                .map(|fill| fill.executed_at_ms);
            entry
                .child(
                    div()
                        .pt(px(7.))
                        .text_size(px(14.))
                        .line_height(px(21.))
                        .child(super::super::selection::MessageText {
                            id: format!("episode-body-{}", episode.episode_ref).into(),
                            text: episode.recap.text.clone().into(),
                            scroll: panel.scroll.clone(),
                            bold: false,
                        }),
                )
                .when_some(timestamp, |entry, timestamp| {
                    let desktop = desktop.clone();
                    let fill_ref = episode.replay.as_ref().unwrap().fill_ref;
                    let id = format!("episode-play-{}", episode.episode_ref);
                    let replay = button(p, id.clone(), false)
                        .child("从首笔成交回放")
                        .on_click(move |_, window, cx| {
                            desktop.update(cx, |app, cx| {
                                if app.current == session
                                    && app.can_replay_episode_fill(fill_ref, timestamp, cx)
                                {
                                    app.sessions[session].watch.open = false;
                                    app.start_trade_replay(Some(timestamp), window, cx);
                                }
                            });
                        });
                    entry.child(replay)
                })
                .when(episode.replay.is_some() && timestamp.is_none(), |entry| {
                    entry.child(metadata(p, "当前图表尚未载入本轮的首笔成交和对应 K 线。"))
                })
        })
}
