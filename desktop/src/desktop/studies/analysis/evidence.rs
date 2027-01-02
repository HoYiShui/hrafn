use super::*;
use crate::api::studies::export::{Files, Target};
use crate::desktop::conversation_actions::copy_text;
use serde_json::json;
use sha2::{Digest, Sha256};

pub(super) enum Source {
    Loading(Uuid),
    Missing,
    Incomplete,
    Conflict,
    Ready(Target, Vec<String>),
}

fn utc(value: &Value) -> String {
    value
        .as_i64()
        .and_then(|ms| jiff::Timestamp::from_millisecond(ms).ok())
        .map(|time| time.strftime("%Y-%m-%d %H:%M:%S%.3f").to_string())
        .unwrap_or_else(|| "缺失".into())
}

// get_study_files validates the frozen pages and reconstructs the exact worker input.
// Also bind that response to the analysis already on screen, including its question.
fn coverage(files: &Files, run: &Analysis) -> Option<Vec<String>> {
    let read = |name| {
        files
            .iter()
            .find(|(key, _)| *key == name)
            .map(|(_, bytes)| bytes)
    };
    let source: Value = serde_json::from_slice(read("source.json")?).ok()?;
    let evidence: Value = serde_json::from_slice(read("evidence.json")?).ok()?;
    let report: Value = serde_json::from_slice(read("analysis-result.json")?).ok()?;
    if source["analysis"]["question"] != run.question
        || source["analysis"]["run_ref"] != json!(run.run_ref)
        || source["revision"] != run.revision
        || read("analysis.py")? != run.code.as_ref()?.as_bytes()
        || &report != run.result.as_ref()?
    {
        return None;
    }
    let mut lines = vec![format!(
        "选区截至 {} UTC",
        utc(&source["selection"]["as_of_ms"])
    )];
    for (item, result) in source["coverage"]
        .as_array()?
        .iter()
        .zip(evidence["artifact"]["results"].as_array()?)
    {
        let pages = result["data"]["pages"].as_array()?;
        let times = |key: &str| {
            pages
                .iter()
                .map(|page| page[key].as_i64())
                .collect::<Option<Vec<_>>>()
        };
        let observed = times("observed_at_ms")?;
        let latest = times("source_time_ms").and_then(|v| v.into_iter().max());
        lines.push(format!("{}  ·  {} 根已收盘 K 线 / {} 页\n首开 {} 至末收 {} UTC\n最新来源 {} UTC\n观测 {} 至 {} UTC",
            item["instrument"].as_str()?, item["rows"], item["pages"], utc(&item["open_time_ms"]), utc(&item["close_time_ms"]),
            utc(&json!(latest)), utc(&json!(observed.iter().min())), utc(&json!(observed.iter().max()))));
    }
    Some(lines)
}

enum ReportError {
    Incomplete,
    Conflict,
}

fn validate_report(study: &Study, run: &Analysis) -> Result<(), ReportError> {
    let report = run.result.as_ref().ok_or(ReportError::Incomplete)?;
    let source = &report["source"];
    let expected = json!({"task_ref": study.task_ref, "revision": study.revision,
        "interval": study.interval, "instruments": study.instruments});
    if run.revision != study.revision
        || run.run_ref.is_nil()
        || expected
            .as_object()
            .unwrap()
            .iter()
            .any(|(key, value)| !source[key].is_null() && source[key] != *value)
    {
        return Err(ReportError::Conflict);
    }
    let code = run.code.as_ref().ok_or(ReportError::Incomplete)?;
    if !report["script_sha256"].is_null()
        && report["script_sha256"] != format!("{:x}", Sha256::digest(code.as_bytes()))
    {
        return Err(ReportError::Conflict);
    }
    if [
        "task_ref",
        "revision",
        "interval",
        "instruments",
        "venue",
        "network",
        "basis",
        "evidence_sha256",
    ]
    .iter()
    .any(|key| source[*key].is_null())
        || [
            "python",
            "backend",
            "timeout_seconds",
            "script_sha256",
            "input_sha256",
            "worker_sha256",
            "sha256",
            "result",
        ]
        .iter()
        .any(|key| report[*key].is_null())
    {
        return Err(ReportError::Incomplete);
    }
    Ok(())
}

impl Desktop {
    pub(super) fn request_analysis_evidence(&mut self, index: usize, cx: &mut Context<Self>) {
        let state = &self.sessions[index].studies;
        let Some(w) = &state.analysis else { return };
        let Some(run) = &w.run else { return };
        let Some(study) = (match &w.delegation {
            Some(d) => d.study.as_ref(),
            None => state.items.iter().find(|s| w.matches(s)),
        }) else {
            return;
        };
        let Some((client, target)) = self.export_target(index, study, Some(run.run_ref)) else {
            return;
        };
        if let Err(reason) = validate_report(study, run) {
            if let Some(w) = &mut self.sessions[index].studies.analysis {
                w.evidence = Some(match reason {
                    ReportError::Incomplete => Source::Incomplete,
                    ReportError::Conflict => Source::Conflict,
                });
            }
            return;
        }
        let study = study.clone();
        let run = run.clone();
        let token = Uuid::new_v4();
        let Some(w) = &mut self.sessions[index].studies.analysis else {
            return;
        };
        w.evidence = Some(Source::Loading(token));
        let load = cx.background_spawn(async move {
            let source = match client.get_study_files(target, &study) {
                Ok(files) => coverage(&files, &run)
                    .map_or(Source::Conflict, |lines| Source::Ready(target, lines)),
                Err(Failure::Conflict) => Source::Conflict,
                Err(_) => Source::Missing,
            };
            (study, source)
        });
        cx.spawn(async move |this, cx| {
            let (study, source) = load.await;
            let _ = this.update(cx, |app, cx| {
                if app.export_target(index, &study, target.run).map(|(_, t)| t) != Some(target) {
                    return;
                }
                let Some(w) = &mut app.sessions[index].studies.analysis else {
                    return;
                };
                if !matches!(w.evidence, Some(Source::Loading(id)) if id == token) {
                    return;
                }
                w.evidence = Some(source);
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn render_analysis_evidence(
        &self,
        index: usize,
        w: &Workspace,
        study: &Study,
        p: &'static Palette,
        cx: &Context<Self>,
    ) -> Div {
        let mut view = div().flex().flex_col().gap(px(8.));
        let summary = || {
            div()
                .child("研究摘要")
                .child(div().child(study.summary.clone()))
        };
        if w.writing || !w.loaded || w.notice.is_some() {
            return view.child("正在核对本次分析，执行依据暂不可用");
        }
        let Some(run) = &w.run else {
            return view.child("暂无分析运行，执行依据缺失").child(summary());
        };
        view = view.child(format!(
            "第 {} 版 · {} · 运行 {}",
            run.revision,
            get_phase_label(run.status),
            run.run_ref
        ));
        if run.status != Phase::Completed {
            return view
                .child("本次运行未完成，无完成报告或执行摘要")
                .child(summary());
        }
        let Some(report) = &run.result else {
            return view.child("执行报告缺失").child(summary());
        };
        let source = &report["source"];
        let raw = || {
            div().child("分析报告 · 原始 JSON").child(
                div()
                    .font_family("Menlo")
                    .child(serde_json::to_string_pretty(report).unwrap()),
            )
        };
        if matches!(
            w.evidence,
            None | Some(Source::Incomplete | Source::Conflict)
        ) {
            let message = match w.evidence {
                Some(Source::Conflict) => "来源、脚本或运行不一致，无法核对本次分析",
                Some(Source::Incomplete) => "旧记录或字段缺失，无法核对执行环境、样本覆盖与摘要",
                _ if run.code.is_none() => "脚本缺失，无法核对执行依据",
                _ => "本次执行依据暂不可用，点击研究依据重试",
            };
            return view
                .child(div().text_color(rgb(p.negative)).child(message))
                .child(summary())
                .child(raw());
        }
        let field = |v: &Value| {
            v.as_str()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("缺失")
                .to_owned()
        };
        view = view
            .child(format!(
                "Python {} · {} · 超时上限 {} 秒",
                field(&report["python"]),
                field(&report["backend"]),
                report["timeout_seconds"]
                    .as_u64()
                    .map_or_else(|| "缺失".into(), |v| v.to_string())
            ))
            .child(format!(
                "{} · {} · {} · {}",
                field(&source["venue"]),
                field(&source["network"]),
                field(&source["basis"]),
                study.interval
            ));
        let target = self
            .export_target(index, study, Some(run.run_ref))
            .map(|(_, t)| t);
        match &w.evidence {
            Some(Source::Ready(t, lines)) if Some(*t) == target => {
                view = view.children(lines.iter().cloned().map(|s| div().child(s)))
            }
            Some(Source::Loading(_)) => view = view.child("正在核对来源时间和样本覆盖…"),
            _ => view = view.child("来源时间与样本覆盖缺失，无法核对输入。点击研究依据重试。"),
        }
        view = view.child("报告记录 · SHA-256");
        for (id, label, value) in [
            ("script", "脚本", &report["script_sha256"]),
            ("input", "输入", &report["input_sha256"]),
            ("worker", "执行器", &report["worker_sha256"]),
            ("evidence", "研究证据", &source["evidence_sha256"]),
            ("report", "执行报告", &report["sha256"]),
        ] {
            let hash = field(value);
            if hash.len() != 64
                || !hash
                    .bytes()
                    .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
            {
                view = view.child(format!("{label} · 摘要缺失或格式无效"));
                continue;
            }
            let mut line =
                row()
                    .gap(px(8.))
                    .child(label)
                    .child(div().font_family("Menlo").child(format!(
                        "{}…{}",
                        &hash[..12],
                        &hash[56..]
                    )));
            if let Some(Source::Ready(t, _)) = &w.evidence
                && Some(*t) == target
            {
                let expected = *t;
                let study = study.clone();
                let copy = button(p, format!("study-analysis-copy-{id}"), false)
                    .child("复制完整摘要")
                    .on_click(cx.listener(move |app, _, _, cx| {
                        if app.current != index
                            || app
                                .export_target(index, &study, expected.run)
                                .map(|(_, t)| t)
                                != Some(expected)
                        {
                            return;
                        }
                        let Some(w) = &app.sessions[index].studies.analysis else {
                            return;
                        };
                        if w.preview == Preview::Report
                            && matches!(w.evidence, Some(Source::Ready(t, _)) if t == expected)
                        {
                            copy_text(cx, hash.clone());
                        }
                    }));
                line = line.child(copy);
            }
            view = view.child(line);
        }
        view.child(summary()).child(raw())
    }
}
