use super::*;
use crate::api::studies::export::{Files, Target};
use rustix::fs::{CWD, RenameFlags, renameat_with};
use std::{
    fs::OpenOptions,
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
};
use tempfile::TempDir;

pub(super) struct Save {
    target: Target,
    field: Entity<TextInput>,
    previous_focus: Option<FocusHandle>,
    saved: Option<PathBuf>,
    busy: bool,
    notice: Option<&'static str>,
}

fn folder(target: Target) -> String {
    let mut name = format!("Hrafn-{}-v{}", target.task, target.revision);
    if let Some(run) = target.run {
        name.push_str(&format!("-{run}"));
    }
    name
}

fn stage_files(parent: &Path, files: Files) -> std::io::Result<TempDir> {
    let temp = tempfile::Builder::new()
        .prefix(".hrafn-")
        .permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700))
        .tempdir_in(parent)?;
    for (name, bytes) in files {
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(temp.path().join(name))?;
        file.write_all(&bytes)?;
        file.sync_all()?;
    }
    Ok(temp)
}

impl Desktop {
    pub(super) fn export_target(
        &self,
        index: usize,
        study: &Study,
        run: Option<Uuid>,
    ) -> Option<(Client, Target)> {
        let session = self.sessions.get(index)?;
        let state = &session.studies;
        if state.offline
            || study.status != Status::Completed
            || state.pending.contains_key(&study.task_ref)
        {
            return None;
        }
        let ((client, owner), personal) = if run.is_some() || self.personal == Some(index) {
            let workspace = state
                .analysis
                .as_ref()
                .filter(|w| w.can_export(study, run))?;
            let source = workspace.export_source();
            if source.is_some() != (self.personal == Some(index)) {
                return None;
            }
            (self.analysis_remote(index)?, source)
        } else {
            (self.study_remote(index)?, None)
        };
        if personal.is_none() && !state.items.contains(study) {
            return None;
        }
        Some((
            client.clone(),
            Target {
                session: *owner,
                task: study.task_ref,
                revision: study.revision,
                run,
                personal,
                generation: session.result_poll.access_generation,
            },
        ))
    }

    pub(super) fn study_export_controls(
        &self,
        index: usize,
        study: &Study,
        run: Option<Uuid>,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Div {
        let Some((_, target)) = self.export_target(index, study, run) else {
            return div();
        };
        let desktop = desktop.clone();
        let mut panel = div().flex().flex_col().gap(px(8.)).w_full().min_w_0();
        let save = self.sessions[index].studies.export.as_ref();
        let Some(save) = save.filter(|s| s.target == target) else {
            let label = if run.is_some() {
                "保存本次分析…"
            } else {
                "保存研究文件…"
            };
            return panel.child(
                row().child(
                    button(
                        p,
                        format!("study-save-{}", run.unwrap_or(target.task)),
                        false,
                    )
                    .child(label)
                    .on_click(move |_, window, cx| {
                        desktop.update(cx, |app, cx| {
                            let field = cx.new(|cx| {
                                TextInput::new(window, cx)
                                    .placeholder("选择目录或粘贴本地目录绝对路径")
                            });
                            let previous_focus = app.sessions[index]
                                .studies
                                .analysis
                                .as_ref()
                                .and_then(|w| w.question_focus(cx))
                                .or_else(|| window.focused(cx));
                            window.focus(&field.read(cx).focus().clone(), cx);
                            app.sessions[index].studies.export = Some(Save {
                                previous_focus,
                                saved: None,
                                target,
                                field,
                                busy: false,
                                notice: None,
                            });
                            app.refresh_study_rows(index, cx);
                        })
                    }),
                ),
            );
        };
        if save.busy {
            return panel.child("正在核对授权和研究文件…");
        }
        let field = save.field.clone();
        let id = field.entity_id();
        let pick = desktop.clone();
        let cancel = desktop.clone();
        let study = study.clone();
        let contents = if run.is_some() {
            "CSV、脚本、输入、结果、证据和来源"
        } else {
            "CSV、证据和来源"
        };
        panel = panel
            .child(format!(
                "第 {} 版 · {contents} · 新建子目录，不覆盖已有文件",
                target.revision
            ))
            .child(
                div()
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .child(field),
            )
            .child(
                row()
                    .flex_wrap()
                    .gap(px(4.))
                    .child(
                        button(p, "study-save-pick", false)
                            .child("选择目录…")
                            .on_click(move |_, _, cx| {
                                let selection = cx.prompt_for_paths(PathPromptOptions {
                                    files: false,
                                    directories: true,
                                    multiple: false,
                                    prompt: Some("选择保存位置".into()),
                                });
                                pick.update(cx, |_, cx| {
                                    cx.spawn(async move |this, cx| {
                                        let result = selection.await;
                                        let _ = this.update(cx, |app, cx| {
                                            let Some(save) =
                                                app.sessions[index].studies.export.as_mut().filter(
                                                    |s| s.field.entity_id() == id && !s.busy,
                                                )
                                            else {
                                                return;
                                            };
                                            match result {
                                                Ok(Ok(None)) => return,
                                                Ok(Ok(Some(paths)))
                                                    if paths.len() == 1
                                                        && paths[0].to_str().is_some() =>
                                                {
                                                    save.field.update(cx, |f, cx| {
                                                        f.set_text(
                                                            paths[0].display().to_string(),
                                                            cx,
                                                        )
                                                    });
                                                    save.notice = None;
                                                    save.saved = None;
                                                }
                                                _ => {
                                                    save.notice =
                                                        Some("无法选择目录，请输入绝对路径")
                                                }
                                            }
                                            app.refresh_study_rows(index, cx);
                                        });
                                    })
                                    .detach()
                                });
                            }),
                    )
                    .child(
                        button(p, "study-save-confirm", true)
                            .child("保存")
                            .on_click(move |_, _, cx| {
                                desktop.update(cx, |app, cx| {
                                    app.save_study(index, study.clone(), target, id, cx)
                                })
                            }),
                    )
                    .child(
                        button(p, "study-save-cancel", false)
                            .child(if save.saved.is_some() {
                                "完成"
                            } else {
                                "取消"
                            })
                            .on_click(move |_, window, cx| {
                                cancel.update(cx, |app, cx| {
                                    if let Some(save) = app.sessions[index].studies.export.take() {
                                        window.focus(
                                            save.previous_focus.as_ref().unwrap_or(&app.focus),
                                            cx,
                                        );
                                    }
                                    app.refresh_study_rows(index, cx);
                                })
                            }),
                    ),
            );
        panel.children(save.notice).child(
            div().text_size(px(14.)).text_color(rgb(p.muted)).child(
                save.saved
                    .as_ref()
                    .map_or_else(|| folder(target), |path| path.display().to_string()),
            ),
        )
    }

    fn save_study(
        &mut self,
        index: usize,
        study: Study,
        target: Target,
        id: EntityId,
        cx: &mut Context<Self>,
    ) {
        let Some((client, current)) = self.export_target(index, &study, target.run) else {
            return;
        };
        let Some(save) = self.sessions[index]
            .studies
            .export
            .as_mut()
            .filter(|s| s.field.entity_id() == id && !s.busy && current == target)
        else {
            return;
        };
        let parent = PathBuf::from(save.field.read(cx).committed());
        if !parent.is_absolute() {
            save.notice = Some("请选择已有目录或输入其绝对路径");
            self.refresh_study_rows(index, cx);
            return;
        }
        save.saved = None;
        save.busy = true;
        self.refresh_study_rows(index, cx);
        let destination = parent.join(folder(target));
        let visible = study.clone();
        let load = cx.background_spawn(async move {
            let files = client.get_study_files(target, &visible)?;
            Ok(stage_files(&parent, files))
        });
        cx.spawn(async move |this, cx| {
            let result = load.await;
            let _ = this.update(cx, |app, cx| {
                let valid = app
                    .export_target(index, &study, target.run)
                    .is_some_and(|(_, key)| key == target);
                let state = &mut app.sessions[index].studies;
                let Some(save) = state.export.as_mut().filter(|s| s.field.entity_id() == id) else {
                    return;
                };
                if !valid {
                    state.export = None;
                } else if matches!(result, Err(Failure::Denied)) && target.personal.is_some() {
                    state.export = None;
                    app.discard_personal_analysis(index, cx);
                } else {
                    save.busy = false;
                    let mut published = false;
                    // Recheck the live view immediately before the exclusive atomic publish.
                    save.notice = Some(match result {
                        Err(Failure::Denied) => "来源或运行不可读，未保存",
                        Err(Failure::Conflict) => "版本、运行或证据不完整，未保存",
                        Err(Failure::Unavailable) => "读取失败，未保存",
                        Ok(Err(_)) => "无法写入，请检查目录与权限",
                        Ok(Ok(temp)) => match renameat_with(
                            CWD,
                            temp.path(),
                            CWD,
                            &destination,
                            RenameFlags::NOREPLACE,
                        ) {
                            Ok(()) => {
                                let _ = temp.keep();
                                save.saved = Some(destination);
                                published = true;
                                "已保存"
                            }
                            Err(rustix::io::Errno::EXIST) => "同名目录已存在，未覆盖",
                            Err(_) => "无法保存，请检查目录与权限",
                        },
                    });
                    if published {
                        app.record_resource_export(index, target, &study, folder(target));
                    }
                }
                app.refresh_study_rows(index, cx);
            });
        })
        .detach();
    }
}
