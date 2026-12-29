use super::*;
use crate::desktop::tooltip::{Tooltip, TooltipExt};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

const STASH_LIMIT: usize = 20;

#[derive(Clone, Deserialize, Serialize)]
struct PromptEntry {
    id: Uuid,
    text: String,
    at_ms: i64,
}

#[derive(Default)]
pub(in crate::desktop) struct PromptStash {
    entries: Vec<PromptEntry>,
    menu: Option<StashMenu>,
    notice: Option<(usize, u64, String)>,
}

struct StashMenu {
    session: usize,
    revision: u64,
    selected: usize,
    scroll: ScrollHandle,
}

struct StashStore {
    path: PathBuf,
    entries: Vec<PromptEntry>,
    _lock: File,
}

impl StashStore {
    fn read_entries(path: &Path) -> io::Result<Vec<PromptEntry>> {
        match fs::read(path) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(error),
        }
    }

    fn open(root: &Path) -> io::Result<Self> {
        DirBuilder::new().recursive(true).mode(0o700).create(root)?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(root.join("prompt-stash.lock"))?;
        lock.try_lock().map_err(io::Error::other)?;
        let path = root.join("prompt-stash.json");
        let entries = Self::read_entries(&path)?;
        Ok(Self {
            path,
            entries,
            _lock: lock,
        })
    }

    fn save_entries(&self, entries: &[PromptEntry]) -> io::Result<()> {
        let root = self.path.parent().expect("stash directory");
        let mut file = tempfile::NamedTempFile::new_in(root)?;
        serde_json::to_writer(&mut file, entries)?;
        file.flush()?;
        file.as_file().sync_all()?;
        file.persist(&self.path)?;
        File::open(root)?.sync_all()
    }
}

fn append_prompt(current: &str, restored: &str) -> String {
    if current.is_empty() {
        restored.to_owned()
    } else {
        format!("{current}\n\n{restored}")
    }
}

fn prompt_snippet(text: &str) -> String {
    let compact = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if let Some((end, _)) = compact.char_indices().nth(90) {
        format!("{}…", &compact[..end])
    } else {
        compact
    }
}

fn prompt_age(at_ms: i64) -> String {
    let minutes = (jiff::Timestamp::now()
        .as_millisecond()
        .saturating_sub(at_ms)
        / 60_000)
        .max(0);
    match minutes {
        0 => "刚刚".into(),
        1..60 => format!("{minutes} 分钟前"),
        60..1440 => format!("{} 小时前", minutes / 60),
        _ => format!("{} 天前", minutes / 1440),
    }
}

impl PromptStash {
    pub(in crate::desktop) fn load() -> Self {
        Self {
            entries: super::super::super::state::state_root()
                .and_then(|root| StashStore::read_entries(&root.join("prompt-stash.json")))
                .unwrap_or_default(),
            ..Self::default()
        }
    }

    pub(in crate::desktop) fn close_if_edited(&mut self, session: usize, revision: u64) {
        if self
            .menu
            .as_ref()
            .is_some_and(|menu| menu.session == session && menu.revision != revision)
        {
            self.menu = None;
        }
        if self
            .notice
            .as_ref()
            .is_some_and(|(owner, shown, _)| *owner == session && *shown != revision)
        {
            self.notice = None;
        }
    }
}

impl Desktop {
    pub(super) fn can_use_prompt_stash(&self, cx: &App) -> bool {
        let index = self.current;
        let s = &self.sessions[index];
        self.can_edit_visible_composer()
            && !s.field.read(cx).edits().1
            && s.continuity
                .online()
                .is_none_or(|state| !state.data.has_pending_draft())
    }

    pub(in crate::desktop) fn prompt_stash_shortcut(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let key = &event.keystroke;
        if key.key != "s"
            || !key.modifiers.secondary(cx)
            || key.modifiers.alt
            || key.modifiers.shift
            || !self.can_use_prompt_stash(cx)
        {
            return false;
        }
        let s = &self.sessions[self.current];
        if !s.field.read(cx).focus().is_focused(window) && !self.focus.is_focused(window) {
            return false;
        }
        if !event.is_held {
            self.toggle_prompt_stash(window, cx);
        }
        true
    }

    pub(super) fn toggle_prompt_stash(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.can_use_prompt_stash(cx) {
            let result = self.stash_prompt_or_restore(window, cx);
            self.report_stash_result(result, cx);
        }
    }

    fn open_stash_store() -> io::Result<StashStore> {
        StashStore::open(&super::super::super::state::state_root()?)
    }

    fn stash_prompt_or_restore(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> io::Result<()> {
        let index = self.current;
        let text = self.sessions[index].field.read(cx).committed().to_owned();
        let store = Self::open_stash_store()?;
        self.prompt_stash.entries.clone_from(&store.entries);
        if !text.trim().is_empty() {
            if store.entries.len() >= STASH_LIMIT {
                return Err(io::Error::other("暂存已满，请先恢复一条"));
            }
            let mut entries = store.entries.clone();
            entries.insert(
                0,
                PromptEntry {
                    id: Uuid::new_v4(),
                    text,
                    at_ms: jiff::Timestamp::now().as_millisecond(),
                },
            );
            // Make a durable copy before replacing the editor contents.
            store.save_entries(&entries)?;
            self.prompt_stash.entries = entries;
            self.prompt_stash.menu = None;
            self.persist_stash_draft(index, String::new(), cx)?;
        } else {
            match store.entries.len() {
                0 => return Err(io::Error::other("没有暂存草稿。有草稿时按 ⌘S 暂存。")),
                1 => {
                    let id = store.entries[0].id;
                    self.restore_stashed_prompt(store, id, cx)?;
                }
                _ => self.toggle_stash_menu(cx),
            }
        }
        self.focus_composer(window, cx);
        Ok(())
    }

    fn restore_stashed_prompt(
        &mut self,
        store: StashStore,
        id: Uuid,
        cx: &mut Context<Self>,
    ) -> io::Result<()> {
        let mut entries = store.entries.clone();
        let Some(position) = entries.iter().position(|entry| entry.id == id) else {
            self.prompt_stash.entries = entries;
            self.prompt_stash.menu = None;
            return Err(io::Error::other("暂存草稿已在其他窗口恢复"));
        };
        let entry = entries.remove(position);
        let index = self.current;
        let text = append_prompt(self.sessions[index].field.read(cx).committed(), &entry.text);
        // Preserve the stash entry if persisting the restored draft fails.
        self.persist_stash_draft(index, text, cx)?;
        self.prompt_stash.menu = None;
        store.save_entries(&entries)?;
        self.prompt_stash.entries = entries;
        Ok(())
    }

    fn report_stash_result(&mut self, result: io::Result<()>, cx: &mut Context<Self>) {
        self.prompt_stash.notice = result.err().map(|error| {
            let revision = self.sessions[self.current].field.read(cx).edits().0;
            (self.current, revision, error.to_string())
        });
        cx.notify();
    }

    fn toggle_stash_menu(&mut self, cx: &App) {
        let index = self.current;
        self.prompt_stash.menu = if self.stash_menu().is_some() {
            None
        } else {
            Some(StashMenu {
                session: index,
                revision: self.sessions[index].field.read(cx).edits().0,
                selected: 0,
                scroll: ScrollHandle::new(),
            })
        };
    }

    fn stash_menu(&self) -> Option<&StashMenu> {
        self.prompt_stash
            .menu
            .as_ref()
            .filter(|menu| menu.session == self.current)
    }

    pub(super) fn stash_bar_height(&self, viewport_height: f32) -> f32 {
        if !self.can_edit_visible_composer() {
            return 0.;
        }
        let rows = self.prompt_stash.entries.len();
        let list = if self.stash_menu().is_some() {
            30. + (27. * rows as f32).min((viewport_height * 0.25).clamp(66., 180.))
        } else if rows > 0 {
            29.
        } else {
            0.
        };
        let notice = self
            .prompt_stash
            .notice
            .as_ref()
            .is_some_and(|(owner, _, _)| *owner == self.current);
        list + if notice { 20. } else { 0. }
    }

    pub(super) fn close_stash_menu(&mut self, cx: &mut Context<Self>) -> bool {
        if self.stash_menu().is_none() {
            return false;
        }
        self.prompt_stash.menu = None;
        cx.notify();
        true
    }

    pub(super) fn move_stash_selection(&mut self, older: bool, cx: &mut Context<Self>) -> bool {
        if self.stash_menu().is_none() || !self.can_use_prompt_stash(cx) {
            return false;
        }
        let len = self.prompt_stash.entries.len();
        if len > 0 {
            let menu = self.prompt_stash.menu.as_mut().expect("open stash menu");
            menu.selected = if older {
                (menu.selected + len - 1) % len
            } else {
                (menu.selected + 1) % len
            };
            menu.scroll.scroll_to_item(menu.selected);
            cx.notify();
        }
        true
    }

    pub(super) fn restore_selected_prompt(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(menu) = self.stash_menu() else {
            return false;
        };
        if let Some(entry) = self.prompt_stash.entries.get(menu.selected) {
            self.select_stashed_prompt(entry.id, window, cx);
        }
        true
    }

    fn select_stashed_prompt(&mut self, id: Uuid, window: &mut Window, cx: &mut Context<Self>) {
        if self.can_use_prompt_stash(cx) {
            let result = Self::open_stash_store()
                .and_then(|store| self.restore_stashed_prompt(store, id, cx));
            self.report_stash_result(result, cx);
            self.focus_composer(window, cx);
        }
    }

    pub(super) fn render_prompt_stash(&self, window: &Window, cx: &Context<Self>) -> Option<Div> {
        let p = Palette::get(cx);
        let entries = &self.prompt_stash.entries;
        let notice = self
            .prompt_stash
            .notice
            .as_ref()
            .filter(|(owner, _, _)| *owner == self.current);
        if !self.can_edit_visible_composer() || (entries.is_empty() && notice.is_none()) {
            return None;
        }
        let menu = self.stash_menu();
        let index = self.current;
        let label = format!("暂存 {}", entries.len());
        let toggle = || {
            button(p, "stash-toggle", false)
                .h(px(24.))
                .text_size(px(12.))
                .aria_expanded(menu.is_some())
                .desktop_tip(Tooltip::with_meta("暂存草稿", "⌘S"))
                .child(glyph(
                    include_bytes!("../../../../assets/composer-stash.svg"),
                    13.,
                    p.muted,
                ))
                .child(label.clone())
                .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                .on_click(cx.listener(move |app, _, window, cx| {
                    if app.current == index && app.can_use_prompt_stash(cx) {
                        app.toggle_stash_menu(cx);
                        app.focus_composer(window, cx);
                        cx.notify();
                    }
                }))
        };
        let panel = menu.map(|menu| {
            div()
                .w_full()
                .rounded(px(12.))
                .border_1()
                .border_color(rgb(p.border))
                .bg(rgb(p.surface))
                .child(
                    row()
                        .px(px(4.))
                        .border_b_1()
                        .border_color(rgb(p.border))
                        .child(toggle()),
                )
                .child(
                    div()
                        .id("stash-list")
                        .max_h((window.viewport_size().height * 0.25).clamp(px(66.), px(180.)))
                        .overflow_y_scroll()
                        .track_scroll(&menu.scroll)
                        .children(entries.iter().enumerate().map(|(row_index, entry)| {
                            let id = entry.id;
                            let snippet = prompt_snippet(&entry.text);
                            button(
                                p,
                                format!("stash-restore-{row_index}"),
                                row_index == menu.selected,
                            )
                            .w_full()
                            .min_w_0()
                            .justify_between()
                            .h(px(27.))
                            .text_size(px(12.))
                            .aria_label(format!("恢复暂存草稿 · {snippet}"))
                            .child(div().min_w_0().truncate().child(snippet))
                            .child(
                                div()
                                    .flex_shrink_0()
                                    .text_color(rgb(p.muted))
                                    .child(prompt_age(entry.at_ms)),
                            )
                            .on_mouse_down(MouseButton::Left, |_, window, _| {
                                window.prevent_default()
                            })
                            .on_click(cx.listener(
                                move |app, _, window, cx| {
                                    if app.current == index {
                                        app.select_stashed_prompt(id, window, cx);
                                    }
                                },
                            ))
                        })),
                )
        });
        Some(
            div()
                .w_full()
                .pb(px(4.))
                .when(menu.is_none() && !entries.is_empty(), |bar| {
                    bar.child(row().justify_end().child(toggle()))
                })
                .children(panel)
                .children(notice.map(|(_, _, text)| {
                    div()
                        .id("stash-notice")
                        .role(Role::Status)
                        .text_size(px(12.))
                        .text_color(rgb(p.muted))
                        .child(text.clone())
                })),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::{PromptEntry, StashStore, append_prompt, prompt_snippet};
    use std::fs;
    use uuid::Uuid;

    #[test]
    fn stash_updates_are_exclusive_and_preserve_exact_text() {
        let root = tempfile::tempdir().unwrap();
        let store = StashStore::open(root.path()).unwrap();
        assert!(StashStore::open(root.path()).is_err());
        let entry = PromptEntry {
            id: Uuid::new_v4(),
            text: "  样例\n\n".into(),
            at_ms: 1,
        };
        store.save_entries(std::slice::from_ref(&entry)).unwrap();
        drop(store);
        let store = StashStore::open(root.path()).unwrap();
        assert_eq!(store.entries[0].id, entry.id);
        assert_eq!(store.entries[0].text, entry.text);
        assert_eq!(
            append_prompt("当前\n ", &entry.text),
            "当前\n \n\n  样例\n\n"
        );
        assert_eq!(prompt_snippet(&entry.text), "样例");
    }

    #[test]
    fn corrupt_stash_is_left_intact() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("prompt-stash.json");
        fs::write(&path, b"{").unwrap();
        assert!(StashStore::open(root.path()).is_err());
        assert_eq!(fs::read(path).unwrap(), b"{");
    }
}
