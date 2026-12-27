use super::*;
use crate::api::studies::samples::{Direction, Forecast, Sample};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::PathBuf,
};

#[derive(Serialize, Deserialize)]
struct Record {
    session: Uuid,
    task: Uuid,
    revision: u64,
    rank: usize,
    instrument: String,
    interval: String,
    start_ms: i64,
    end_ms: i64,
    close: String,
    owner_source: String,
    owner: [Direction; 2],
    predicted_at_ms: i64,
    agent: Option<Forecast>,
    failed_at_ms: Option<i64>,
    revealed_at_ms: Option<i64>,
}

#[derive(Default)]
pub(super) struct Predictions {
    draft: [Option<Direction>; 2],
    record: Option<Record>,
    pending: Option<Uuid>,
    seen: bool,
    error: bool,
}

impl Replay {
    // Rank and task revision can change while the same market outcome remains known.
    fn prediction_paths(&self) -> io::Result<(PathBuf, PathBuf)> {
        let series = &self.series[self.coin];
        let key = format!(
            "{}-{}",
            series.key.instrument.label(),
            series.samples[self.rank].end_ms
        );
        let root = crate::desktop::state::state_root()?.join("study-samples");
        let dir = root.join(format!("{}-{}", self.port, self.session));
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)?;
        Ok((
            dir.join(format!(
                "{key}-{}-{}.json",
                series.key.interval.label(),
                series.samples[self.rank].start_ms
            )),
            root.join(format!("{key}.seen")),
        ))
    }

    pub(super) fn load_predictions(&mut self) -> io::Result<()> {
        let (file, marker) = self.prediction_paths()?;
        let mut state = Predictions {
            seen: marker.try_exists()?,
            ..Default::default()
        };
        if file.try_exists()? {
            let r: Record = serde_json::from_slice(&fs::read(file)?)?;
            let series = &self.series[self.coin];
            let sample = &series.samples[self.rank];
            if r.session != self.session
                || r.instrument != series.key.instrument.label()
                || r.end_ms != sample.end_ms
            {
                return Err(io::Error::other("sample mismatch"));
            }
            if r.start_ms == sample.start_ms
                && r.interval == series.key.interval.label()
                && r.close == sample.close
            {
                state.seen |= r.revealed_at_ms.is_some();
                state.record = Some(r);
            } else if !state.seen {
                return Err(io::Error::other("another sample is sealed at this cutoff"));
            }
        }
        self.predictions = state;
        Ok(())
    }

    fn save_record(&self, record: &Record, first: bool) -> io::Result<()> {
        let (path, marker) = self.prediction_paths()?;
        let tmp = path.with_extension(Uuid::new_v4().to_string());
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        let result = (|| {
            file.write_all(&serde_json::to_vec(record)?)?;
            file.sync_all()?;
            if first {
                fs::hard_link(&tmp, path)
            } else {
                if record.revealed_at_ms.is_some() {
                    fs::OpenOptions::new()
                        .write(true)
                        .create(true)
                        .truncate(false)
                        .mode(0o600)
                        .open(marker)?;
                }
                fs::rename(&tmp, path)
            }
        })();
        let _ = fs::remove_file(tmp);
        result
    }

    fn lock_owner(&mut self) -> io::Result<()> {
        let [Some(day), Some(week)] = self.predictions.draft else {
            return Ok(());
        };
        let series = &self.series[self.coin];
        let sample = &series.samples[self.rank];
        let record = Record {
            session: self.session,
            task: self.task,
            revision: self.revision,
            rank: self.rank + 1,
            instrument: series.key.instrument.label().into(),
            interval: series.key.interval.label().into(),
            start_ms: sample.start_ms,
            end_ms: sample.end_ms,
            close: sample.close.clone(),
            owner_source: crate::PREDICTION_SOURCE.into(),
            owner: [day, week],
            predicted_at_ms: Timestamp::now().as_millisecond(),
            agent: None,
            failed_at_ms: None,
            revealed_at_ms: None,
        };
        self.save_record(&record, true)?;
        self.predictions.record = Some(record);
        Ok(())
    }

    fn update_record(&mut self, change: impl FnOnce(&mut Record)) {
        let Some(mut record) = self.predictions.record.take() else {
            return;
        };
        change(&mut record);
        self.predictions.error = self.save_record(&record, false).is_err();
        self.predictions.record = Some(record);
    }

    pub(super) fn can_leave(&self) -> bool {
        self.predictions.pending.is_none()
    }

    pub(super) fn reveal(&mut self, cx: &mut Context<Desktop>) {
        if !self.can_leave() || self.predictions.error {
            return;
        }
        if let Some(record) = &self.predictions.record {
            if record.revealed_at_ms.is_none() {
                if !self.predictions.seen && record.agent.is_none() && record.failed_at_ms.is_none()
                {
                    return;
                }
                self.update_record(|r| r.revealed_at_ms = Some(Timestamp::now().as_millisecond()));
                if self.predictions.error {
                    cx.notify();
                    return;
                }
            }
        } else if !self.predictions.seen {
            return;
        }
        self.show_sample(self.coin, self.rank, true, cx);
    }
}

fn utc(ms: i64) -> String {
    Timestamp::from_millisecond(ms)
        .map(|t| t.strftime("%Y-%m-%d %H:%M:%S UTC").to_string())
        .unwrap_or_default()
}

fn comparison(sample: &Sample, record: &Record, index: usize) -> String {
    let (period, pct) = if index == 0 {
        ("24h", &sample.return_24h_pct)
    } else {
        ("7d", &sample.return_7d_pct)
    };
    let actual = if pct.trim_start_matches('-') == "0.000000" {
        Direction::Flat
    } else if pct.starts_with('-') {
        Direction::Down
    } else {
        Direction::Up
    };
    let score = |d: Direction| {
        format!(
            "{} {}",
            d.label(),
            if d == actual { "命中" } else { "未中" }
        )
    };
    let agent = record
        .agent
        .as_ref()
        .map(|a| score(a.directions[index]))
        .unwrap_or_else(|| "无预判".into());
    format!(
        "{period} 实际{} · 本人 {} · Agent {agent}",
        actual.label(),
        score(record.owner[index])
    )
}

impl Desktop {
    fn request_sample_forecast(&mut self, cx: &mut Context<Self>) {
        let Some((client, session)) = self.study_remote(self.current).cloned() else {
            return;
        };
        let Some(r) = &mut self.sessions[self.current].studies.replay else {
            return;
        };
        let state = &mut r.predictions;
        let Some(record) = &state.record else { return };
        if state.error
            || state.pending.is_some()
            || state.seen
            || record.agent.is_some()
            || record.revealed_at_ms.is_some()
        {
            return;
        }
        let request = Uuid::new_v4();
        state.pending = Some(request);
        let series = &r.series[r.coin];
        let input = json!({"request_id":request,"revision":r.revision,"instrument":series.key.instrument.label(),"rank":r.rank+1,"end_ms":record.end_ms});
        let task = r.task;
        let load =
            cx.background_spawn(async move { client.request_forecast(session, task, input) });
        cx.spawn(async move |this, cx| {
            let result = load.await;
            let _ = this.update(cx, |app, cx| {
                let Some(r) = app
                    .sessions
                    .iter_mut()
                    .filter_map(|s| s.studies.replay.as_mut())
                    .find(|r| r.predictions.pending == Some(request))
                else {
                    return;
                };
                r.predictions.pending = None;
                r.update_record(|record| match result {
                    Ok(agent) => record.agent = Some(agent),
                    Err(_) => record.failed_at_ms = Some(Timestamp::now().as_millisecond()),
                });
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn prediction_row(&self, r: &Replay, revealed: bool, cx: &Context<Self>) -> Div {
        let p = Palette::get(cx);
        let state = &r.predictions;
        let mut bar = row().flex_wrap().gap(px(10.)).px(px(16.)).py(px(7.));
        if state.error {
            return bar.child("本地预判记录读写失败，请返回后重试");
        }
        if state.seen {
            bar = bar.child("已揭晓 · 复盘");
        }
        if r.rank == 0 {
            bar = bar.child("首名结果可能已在摘要披露");
        }
        if let Some(record) = &state.record {
            let origin = if record.owner_source == "gpui_replay" {
                "本人侧回放"
            } else {
                "本人手动"
            };
            if record.task != r.task || record.revision != r.revision || record.rank != r.rank + 1 {
                bar = bar.child(format!(
                    "沿用原研究第 {} 版 · 第 {} 名",
                    record.revision, record.rank
                ));
            }
            bar = bar.child(format!(
                "{origin} · {} · 24h {} / 7d {}",
                utc(record.predicted_at_ms),
                record.owner[0].label(),
                record.owner[1].label()
            ));
            if let Some(agent) = &record.agent {
                bar = bar.child(format!(
                    "Agent 已记录 · {} · {}",
                    agent.model,
                    utc(agent.predicted_at_ms)
                ));
            } else if state.pending.is_some() {
                return bar.child("Agent 独立预判中…");
            } else if !state.seen && record.revealed_at_ms.is_none() {
                let failed = record.failed_at_ms.is_some();
                bar = bar.child(
                    button(p, "study-agent", true)
                        .child(if failed {
                            "Agent 未取得预判 · 重试"
                        } else {
                            "请求 Agent 独立预判"
                        })
                        .on_click(cx.listener(|app, _, _, cx| app.request_sample_forecast(cx))),
                );
                if !failed {
                    return bar;
                }
            }
            if revealed {
                for i in 0..2 {
                    bar = bar.child(comparison(&r.series[r.coin].samples[r.rank], record, i));
                }
            }
        } else if !state.seen {
            bar = bar.child("本人预判");
            for (i, period) in ["24h", "7d"].into_iter().enumerate() {
                bar = bar.child(period);
                for (id, d) in [
                    ("up", Direction::Up),
                    ("flat", Direction::Flat),
                    ("down", Direction::Down),
                ] {
                    bar = bar.child(
                        button(p, format!("study-{period}-{id}"), state.draft[i] == Some(d))
                            .child(d.label())
                            .on_click(cx.listener(move |app, _, _, cx| {
                                if let Some(r) = &mut app.sessions[app.current].studies.replay {
                                    r.predictions.draft[i] = Some(d);
                                    cx.notify();
                                }
                            })),
                    );
                }
            }
            if state.draft.iter().all(Option::is_some) {
                bar = bar.child(
                    button(p, "study-lock", true)
                        .child("锁定本人预判")
                        .on_click(cx.listener(|app, _, _, cx| {
                            if let Some(r) = &mut app.sessions[app.current].studies.replay {
                                r.predictions.error = r.lock_owner().is_err();
                                cx.notify();
                            }
                        })),
                );
            }
            return bar;
        }
        let (id, label) = if revealed {
            ("study-hide", "重新遮住")
        } else if state
            .record
            .as_ref()
            .is_some_and(|r| r.agent.is_none() && r.revealed_at_ms.is_none())
        {
            ("study-reveal", "仅揭晓本人 · 不再补判")
        } else {
            ("study-reveal", "揭晓后续")
        };
        bar.child(
            button(p, id, true)
                .child(label)
                .on_click(cx.listener(move |app, _, _, cx| {
                    if let Some(r) = &mut app.sessions[app.current].studies.replay {
                        if revealed {
                            r.show_sample(r.coin, r.rank, false, cx);
                        } else {
                            r.reveal(cx);
                        }
                    }
                })),
        )
    }
}
