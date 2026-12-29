use super::*;
use crate::api::studies::Highlight;

#[derive(Clone, Copy, PartialEq, Eq)]
struct StudyVersion {
    task: Uuid,
    revision: u64,
}

impl From<&Study> for StudyVersion {
    fn from(study: &Study) -> Self {
        Self {
            task: study.task_ref,
            revision: study.revision,
        }
    }
}

impl StudyVersion {
    fn get(self, items: &[Study]) -> Option<&Study> {
        items
            .iter()
            .find(|study| study.status == Status::Completed && Self::from(*study) == self)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Slot {
    A,
    B,
}

impl Slot {
    const ALL: [Self; 2] = [Self::A, Self::B];

    fn label(self) -> &'static str {
        match self {
            Self::A => "A",
            Self::B => "B",
        }
    }

    fn key(self) -> &'static str {
        match self {
            Self::A => "a",
            Self::B => "b",
        }
    }
}

#[derive(Default)]
pub(in crate::desktop) struct StudyComparison {
    generation: Option<u64>,
    slots: [Option<StudyVersion>; 2],
    invalidated: bool,
    pub(in crate::desktop) snapshot: Option<Uuid>,
}

impl StudyComparison {
    pub(in crate::desktop) fn suspend_for_session_switch(&mut self) {
        self.generation = None;
        self.snapshot = None;
    }

    pub(in crate::desktop) fn is_current(&self, generation: u64) -> bool {
        self.generation == Some(generation)
    }

    pub(in crate::desktop) fn apply_read(&mut self, items: &[Study], generation: u64) {
        if self.generation.is_some_and(|old| old != generation) {
            self.clear_selection();
        }
        self.generation = Some(generation);
        self.retain_current_selection(items);
    }

    pub(in crate::desktop) fn retain_current_selection(&mut self, items: &[Study]) {
        for slot in &mut self.slots {
            if slot.is_some_and(|version| version.get(items).is_none()) {
                *slot = None;
                self.invalidated = true;
            }
        }
    }

    pub(in crate::desktop) fn invalidate_read(&mut self) {
        self.invalidated |= self.slots.iter().any(Option::is_some);
        self.slots = [None; 2];
        self.generation = None;
    }

    fn clear_selection(&mut self) {
        self.slots = [None; 2];
        self.invalidated = false;
    }

    fn get_selection(&self, slot: Slot) -> Option<StudyVersion> {
        self.slots[slot as usize]
    }

    fn select(&mut self, slot: Slot, version: StudyVersion) {
        if !self
            .slots
            .iter()
            .flatten()
            .any(|item| item.task == version.task)
        {
            self.slots[slot as usize] = Some(version);
            if self.slots.iter().all(Option::is_some) {
                self.invalidated = false;
            }
        }
    }
}

fn open_time(ms: i64) -> String {
    jiff::Timestamp::from_millisecond(ms)
        .map(|time| {
            let format = if ms.rem_euclid(60_000) == 0 {
                "%Y-%m-%d %H:%M"
            } else {
                "%Y-%m-%d %H:%M:%S%.3f"
            };
            time.strftime(format).to_string()
        })
        .unwrap_or_else(|_| format!("{ms} ms"))
}

fn stats(study: &Study, instrument: &str) -> [String; 3] {
    let result = study
        .highlights
        .iter()
        .find(|row| row.instrument == instrument);
    match result {
        Some(Highlight {
            samples,
            median_24h_pct,
            median_7d_pct,
            ..
        }) => [
            samples.to_string(),
            median_24h_pct.clone(),
            median_7d_pct.clone(),
        ],
        None if study.instruments.iter().any(|name| name == instrument) => {
            std::array::from_fn(|_| "暂无数据".into())
        }
        None => std::array::from_fn(|_| "未包含".into()),
    }
}

fn comparison_columns() -> Div {
    row().w_full().min_w_0().items_start().gap(px(12.))
}

fn comparison_column() -> Div {
    div().flex_1().min_w_0().flex().flex_col().gap(px(2.))
}

impl Desktop {
    pub(in crate::desktop) fn has_study_comparison_access(&self, index: usize) -> bool {
        let session = &self.sessions[index];
        index == self.current
            && self.can_read_study_comparison(index)
            && !session.studies.offline
            && session
                .studies
                .comparison
                .is_current(session.history_generation)
    }

    pub(in crate::desktop) fn can_read_study_comparison(&self, index: usize) -> bool {
        self.has_resource_access(index) && !self.sessions[index].result_poll.disconnected
    }

    pub(super) fn render_study_comparison(&self, index: usize, cx: &Context<Self>) -> Div {
        let state = &self.sessions[index].studies;
        let p = Palette::get(cx);
        let header = row().justify_between().flex_wrap().gap(px(4.)).child(
            div()
                .text_size(px(14.))
                .font_weight(FontWeight::SEMIBOLD)
                .child("选区对照"),
        );
        let choices = Slot::ALL.map(|slot| {
            state
                .comparison
                .get_selection(slot)
                .and_then(|version| version.get(&state.items))
        });
        let mut panel =
            card(p)
                .gap(px(8.))
                .child(header.when(choices.iter().any(Option::is_some), |header| {
                    header.child(
                        button(p, "study-compare-clear", false)
                            .child("清空对照")
                            .on_click(cx.listener(move |app, _, _, cx| {
                                if app.has_study_comparison_access(index) {
                                    app.sessions[index].studies.comparison.clear_selection();
                                    cx.notify();
                                }
                            })),
                    )
                }));
        if state.comparison.invalidated {
            panel = panel.child(note(p, "所选研究已更新或不可读，请重新选择。"));
        }
        if choices.iter().all(Option::is_none) {
            return panel.child(note(p, "从下方已完成的研究中选两项。"));
        }
        panel = panel.child(
            comparison_columns().children(
                Slot::ALL
                    .into_iter()
                    .zip(choices)
                    .map(|(slot, study)| self.render_comparison_choice(index, slot, study, cx)),
            ),
        );
        let [Some(a), Some(b)] = choices else {
            return panel;
        };
        panel = panel.child(note(
            p,
            "24h 和 7d 为收益中位数（%），从形态末根收盘起算。样本有限。",
        ));
        let instruments = a.instruments.iter().chain(
            b.instruments
                .iter()
                .filter(|name| !a.instruments.contains(name)),
        );
        for instrument in instruments {
            panel = panel.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(2.))
                    .pt(px(6.))
                    .border_t_1()
                    .border_color(rgb(p.border))
                    .child(
                        div()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(instrument.clone()),
                    )
                    .child(comparison_columns().children([a, b].map(|study| {
                        comparison_column().children(
                            ["样本", "24h", "7d"]
                                .into_iter()
                                .zip(stats(study, instrument))
                                .map(|(label, value)| {
                                    row()
                                        .items_start()
                                        .gap(px(4.))
                                        .flex_wrap()
                                        .child(note(p, label).w(px(30.)))
                                        .child(div().min_w_0().child(value))
                                }),
                        )
                    }))),
            );
        }
        panel
    }

    fn render_comparison_choice(
        &self,
        index: usize,
        slot: Slot,
        study: Option<&Study>,
        cx: &Context<Self>,
    ) -> Div {
        let p = Palette::get(cx);
        let column = comparison_column();
        let label = slot.label();
        let key = slot.key();
        let Some(study) = study else {
            return column.child(note(p, format!("{label} · 待选择")));
        };
        let version = StudyVersion::from(study);
        let has_chart = self
            .study_snapshot(index, version.task, study.start_ms, study.end_ms)
            .is_some();
        let actions = row()
            .gap(px(2.))
            .flex_wrap()
            .child(
                button(p, format!("study-compare-report-{key}"), false)
                    .px(px(4.))
                    .child("原研究")
                    .on_click(cx.listener(move |app, _, window, cx| {
                        if app.get_comparison_study(index, slot, version).is_some() {
                            app.open_resource_study(
                                index,
                                version.task,
                                version.revision,
                                window,
                                cx,
                            );
                        }
                    })),
            )
            .when(has_chart, |actions| {
                actions.child(
                    button(p, format!("study-compare-chart-{key}"), false)
                        .px(px(4.))
                        .child("原图")
                        .on_click(cx.listener(move |app, _, window, cx| {
                            let Some(study) = app.get_comparison_study(index, slot, version) else {
                                return;
                            };
                            let Some((row, discussion, mark)) = app.study_snapshot(
                                index,
                                version.task,
                                study.start_ms,
                                study.end_ms,
                            ) else {
                                return;
                            };
                            app.open_sourced_snapshot(
                                index,
                                SnapshotOrigin::Linked(
                                    row,
                                    HistoryLink::Study(version.task, version.revision),
                                ),
                                discussion,
                                mark,
                                window,
                                cx,
                            );
                            let session = &mut app.sessions[index];
                            session.studies.comparison.snapshot =
                                session.history_chart.as_ref().map(|chart| chart.request);
                        })),
                )
            })
            .child(
                button(p, format!("study-compare-remove-{key}"), false)
                    .px(px(4.))
                    .child("移除")
                    .on_click(cx.listener(move |app, _, _, cx| {
                        if app.get_comparison_study(index, slot, version).is_some() {
                            app.sessions[index].studies.comparison.slots[slot as usize] = None;
                            cx.notify();
                        }
                    })),
            );
        column
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(format!("{label} · {}", study.instruments.join(" / "))),
            )
            .child(note(
                p,
                format!("第 {} 版 · {}", study.revision, study.interval),
            ))
            .child(note(p, "首尾 K 线开盘 · UTC"))
            .child(open_time(study.start_ms))
            .child(format!("至 {}", open_time(study.end_ms)))
            .child(note(
                p,
                format!("回看 {} 天 · {}", study.lookback_days, volume(study)),
            ))
            .child(actions)
    }

    fn get_comparison_study(
        &self,
        index: usize,
        slot: Slot,
        version: StudyVersion,
    ) -> Option<&Study> {
        let state = &self.sessions[index].studies;
        if !self.has_study_comparison_access(index)
            || state.comparison.get_selection(slot) != Some(version)
        {
            return None;
        }
        version.get(&state.items)
    }

    pub(super) fn render_study_compare_actions(
        &self,
        index: usize,
        study: &Study,
        cx: &Context<Self>,
    ) -> Vec<AnyElement> {
        if study.status != Status::Completed || !self.has_study_comparison_access(index) {
            return Vec::new();
        }
        let p = Palette::get(cx);
        let state = &self.sessions[index].studies;
        let version = StudyVersion::from(study);
        let selected = Slot::ALL.map(|slot| state.comparison.get_selection(slot));
        if let Some(slot) = Slot::ALL
            .into_iter()
            .find(|&slot| selected[slot as usize] == Some(version))
        {
            return vec![
                note(p, format!("已选 {}", slot.label()))
                    .text_color(rgb(p.accent))
                    .into_any_element(),
            ];
        }
        let empty = Slot::ALL
            .into_iter()
            .find(|&slot| selected[slot as usize].is_none());
        Slot::ALL
            .into_iter()
            .filter(|&slot| empty.is_none_or(|empty| slot == empty))
            .map(|slot| {
                let key = slot.key();
                let label =
                    empty.map_or_else(|| format!("换作 {}", slot.label()), |_| "加入对照".into());
                button(
                    p,
                    format!("study-compare-select-{key}-{}", version.task),
                    false,
                )
                .child(label)
                .on_click(cx.listener(move |app, _, _, cx| {
                    if !app.has_study_comparison_access(index) {
                        return;
                    }
                    let state = &mut app.sessions[index].studies;
                    if version.get(&state.items).is_some()
                        && state.comparison.get_selection(slot) == selected[slot as usize]
                    {
                        state.comparison.select(slot, version);
                        cx.notify();
                    }
                }))
                .into_any_element()
            })
            .collect()
    }
}

fn volume(study: &Study) -> &'static str {
    if study.include_volume {
        "含成交量"
    } else {
        "不含成交量"
    }
}

pub(super) fn study_range(study: &Study) -> String {
    format!(
        "{} 至 {} UTC",
        open_time(study.start_ms),
        open_time(study.end_ms)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn study(task: u128) -> Study {
        Study {
            task_ref: Uuid::from_u128(task),
            revision: 1,
            status: Status::Completed,
            interval: "4h".into(),
            instruments: vec!["BTC".into()],
            start_ms: 14_400_000,
            end_ms: 28_800_000,
            lookback_days: 90,
            include_volume: true,
            completed_pages: 10,
            total_pages: 10,
            summary: String::new(),
            highlights: Vec::new(),
            created_at_ms: 0,
            updated_at_ms: 1,
        }
    }

    #[::core::prelude::v1::test]
    fn a_new_revision_requires_explicit_reselection() {
        let mut items = vec![study(1), study(2)];
        let [a, b] = [StudyVersion::from(&items[0]), StudyVersion::from(&items[1])];
        let mut compare = StudyComparison::default();
        compare.apply_read(&items, 3);
        compare.select(Slot::A, a);
        compare.select(Slot::B, a);
        assert_eq!(
            compare.slots.map(|v| v.map(|v| v.task)),
            [Some(a.task), None]
        );
        compare.select(Slot::B, b);
        items[0].revision += 1;
        compare.apply_read(&items, 3);
        assert!(compare.invalidated);
        assert!(compare.get_selection(Slot::A).is_none());
        assert!(compare.get_selection(Slot::B) == Some(b));
        compare.select(Slot::A, StudyVersion::from(&items[0]));
        assert!(!compare.invalidated);
        items[1].status = Status::Queued;
        compare.retain_current_selection(&items);
        assert!(compare.get_selection(Slot::B).is_none());
        assert!(!compare.is_current(4));
        compare.apply_read(&items, 4);
        assert_eq!(compare.slots.map(|v| v.is_some()), [false, false]);
    }

    #[::core::prelude::v1::test]
    fn comparison_matches_by_instrument_and_preserves_decimal_strings() {
        let mut legacy = study(1);
        legacy.instruments.push("ETH".into());
        let mut complete = study(2);
        complete.instruments.insert(0, "SOL".into());
        complete.highlights = vec![
            Highlight {
                instrument: "SOL".into(),
                samples: 4,
                median_24h_pct: "-9.500000".into(),
                median_7d_pct: "0.010000".into(),
            },
            Highlight {
                instrument: "BTC".into(),
                samples: 7,
                median_24h_pct: "-0.000000".into(),
                median_7d_pct: "1.001000".into(),
            },
        ];
        assert_eq!(stats(&legacy, "BTC"), ["暂无数据"; 3]);
        assert_eq!(stats(&legacy, "SOL"), ["未包含"; 3]);
        assert_eq!(stats(&complete, "BTC"), ["7", "-0.000000", "1.001000"]);
        assert_eq!(stats(&complete, "ETH"), ["未包含"; 3]);
        assert_eq!(stats(&complete, "SOL"), ["4", "-9.500000", "0.010000"]);
        assert_eq!(
            study_range(&legacy),
            "1970-01-01 04:00 至 1970-01-01 08:00 UTC"
        );
        assert_eq!(open_time(1), "1970-01-01 00:00:00.001");
    }
}
