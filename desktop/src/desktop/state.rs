use super::chart_state::{ChartWorkspace, deserialize_or_default};
use crate::{
    annotation::Instrument,
    api::{ChartContext, DialogueReference, Discussion, read_chart_context},
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::{
    env,
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use uuid::Uuid;

use hrafn_client::conversation::submission::{self, Submission};

pub(super) type Draft = submission::Draft<Discussion, DialogueReference>;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub(super) struct PendingSend(Submission);

impl AsRef<Submission> for PendingSend {
    fn as_ref(&self) -> &Submission {
        &self.0
    }
}

impl std::ops::Deref for PendingSend {
    type Target = Submission;
    fn deref(&self) -> &Submission {
        &self.0
    }
}

#[derive(Deserialize)]
pub(super) struct SubmittedMessage {
    pub reply_to: Option<DialogueReference>,
    pub steer_event_ref: Option<Uuid>,
    #[serde(default, deserialize_with = "super::attachment::deserialize_info")]
    pub attachment: Option<crate::api::AttachmentInfo>,
    pub text: String,
    pub discussion: Option<Discussion>,
    #[serde(default, deserialize_with = "read_chart_context")]
    pub chart_context: Option<ChartContext>,
    pub watch_layer: Option<serde::de::IgnoredAny>,
    #[serde(default)]
    pub discussion_only: bool,
}

impl SubmittedMessage {
    pub fn is_quoted_discussion(&self) -> bool {
        self.reply_to.is_some() && self.discussion.is_some()
    }
}

impl PendingSend {
    pub fn message(&self) -> SubmittedMessage {
        let mut message: SubmittedMessage =
            serde_json::from_str(&self.body).expect("validated Session message");
        // Core stores full text inputs as discussion-only even though the POST omits this flag.
        message.discussion_only |= message.attachment.is_some();
        message
    }
}

pub(super) type UnavailableDrawings = BTreeSet<(Instrument, i64, Uuid, u64)>;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub(super) struct WorkspaceReceipt {
    #[serde(flatten)]
    pub submitted: hrafn_client::workspace::Submitted,
    // Older receipts only recorded the link. Never infer an old price from the live chart.
    #[serde(default)]
    pub annotation: Option<crate::annotation::Annotation>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub(super) struct SessionState {
    schema_version: u8,
    pub draft: Draft,
    // Resolve quote text from authorized history when displaying or sending.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub http_quotes: Vec<DialogueReference>,
    pub pending: Vec<PendingSend>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub workspace_attachments: std::collections::BTreeMap<Uuid, Vec<Uuid>>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub workspace_receipts: std::collections::BTreeMap<Uuid, WorkspaceReceipt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_subject: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub workspace_ids: BTreeSet<Uuid>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub offline_input_history: Vec<String>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    pub read_follow_ups: std::collections::BTreeSet<Uuid>,
    #[serde(
        default,
        deserialize_with = "deserialize_or_default",
        skip_serializing_if = "BTreeSet::is_empty"
    )]
    pub unavailable_drawings: UnavailableDrawings,
    #[serde(default, deserialize_with = "deserialize_or_default")]
    pub chart_workspace: ChartWorkspace,
}

impl Default for SessionState {
    fn default() -> Self {
        Self {
            schema_version: 1,
            draft: Draft::default(),
            http_quotes: Vec::new(),
            pending: vec![],
            workspace_attachments: Default::default(),
            workspace_receipts: Default::default(),
            workspace_subject: None,
            workspace_ids: Default::default(),
            offline_input_history: Vec::new(),
            read_follow_ups: Default::default(),
            unavailable_drawings: Default::default(),
            chart_workspace: ChartWorkspace::default(),
        }
    }
}

impl SessionState {
    pub fn update_http_quotes(&mut self, quotes: Vec<DialogueReference>) -> bool {
        if self.http_quotes == quotes {
            return false;
        }
        self.http_quotes = quotes;
        self.draft.revision += 1;
        true
    }

    pub fn pending_draft(&self) -> Option<&PendingSend> {
        self.pending.iter().find(|pending| {
            pending.draft_revision == Some(self.draft.revision)
                && !(pending.rejection.is_some() && pending.message().steer_event_ref.is_some())
        })
    }

    pub fn has_pending_draft(&self) -> bool {
        self.pending_draft().is_some()
    }

    pub fn queue_submission(&mut self, body: String) -> Option<PendingSend> {
        if self.has_pending_draft() {
            return None;
        }
        // An explicitly sent draft takes ownership from a rejected steer. Its
        // original request can still be retried without clearing this draft.
        for pending in &mut self.pending {
            if pending.draft_revision == Some(self.draft.revision) {
                pending.0.draft_revision = None;
            }
        }
        Some(self.queue_pending(body, Some(self.draft.revision)))
    }

    pub fn queue_discussion_submission(&mut self, body: String) -> PendingSend {
        self.queue_pending(body, None)
    }

    fn queue_pending(&mut self, body: String, draft_revision: Option<u64>) -> PendingSend {
        let pending = PendingSend(Submission::new(Uuid::new_v4(), body, draft_revision));
        self.pending.push(pending.clone());
        pending
    }

    pub fn set_rejection(&mut self, request_id: Uuid, rejection: Option<String>) -> bool {
        let Some(pending) = self.pending.iter_mut().find(|p| p.request_id == request_id) else {
            return false;
        };
        if pending.rejection == rejection {
            return false;
        }
        pending.0.rejection = rejection;
        true
    }

    pub fn reconcile_receipt(
        &mut self,
        request_id: Uuid,
        composing: bool,
    ) -> Option<(PendingSend, bool)> {
        let result = submission::reconcile_receipt(
            &mut self.draft,
            &mut self.pending,
            request_id,
            composing,
        )?;
        if result.1 {
            self.update_http_quotes(Vec::new());
        }
        Some(result)
    }
}

const DAILY_STATE: &str = "Library/Application Support/Hrafn/Desktop";
const PREVIEW_STATE: &str = "Library/Application Support/Hrafn Preview/Desktop";

fn configured_state_dir() -> io::Result<Option<PathBuf>> {
    let root = env::var_os("HRAFN_DESKTOP_STATE_DIR");
    if root.as_ref().is_some_and(|value| value.is_empty()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "HRAFN_DESKTOP_STATE_DIR is empty",
        ));
    }
    Ok(root.map(PathBuf::from))
}

fn isolated_state_dir(root: &Path, home: &Path) -> io::Result<PathBuf> {
    // Check the existing prefix before creating anything, including through symlinks.
    let daily = home.join(DAILY_STATE);
    let daily = daily.canonicalize().unwrap_or(daily);
    let path = std::path::absolute(root)?;
    if path
        .components()
        .any(|part| part == std::path::Component::ParentDir)
    {
        return Err(io::Error::other("Ambiguous isolated state directory"));
    }
    for prefix in path.ancestors() {
        match prefix.canonicalize() {
            Ok(existing) => {
                let resolved = existing.join(path.strip_prefix(prefix).unwrap());
                if resolved.starts_with(&daily) || daily.starts_with(&resolved) {
                    return Err(io::Error::other(
                        "Refusing daily Desktop state for isolated use",
                    ));
                }
                return Ok(resolved);
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::other("Cannot resolve isolated state directory"))
}

#[cfg(not(test))]
pub(crate) fn state_root() -> io::Result<PathBuf> {
    let root = configured_state_dir()?;
    if !crate::IS_REPLAY && !cfg!(feature = "local-preview") {
        return root.map_or_else(|| Ok(desktop_home()?.join(DAILY_STATE)), Ok);
    }
    let home = desktop_home()?;
    let root = match root {
        Some(path) => path,
        None if crate::IS_REPLAY => {
            return Err(io::Error::other("Replay requires HRAFN_DESKTOP_STATE_DIR"));
        }
        None => home.join(PREVIEW_STATE),
    };
    isolated_state_dir(&root, &home)
}

fn desktop_home() -> io::Result<PathBuf> {
    env::home_dir().ok_or_else(|| io::Error::other("Home directory unavailable"))
}

#[cfg(test)]
pub(crate) fn state_root() -> io::Result<PathBuf> {
    // Never share offline keys or navigation state between tests or with the application.
    thread_local! {
        static ROOT: io::Result<tempfile::TempDir> = (|| {
            let parent = configured_state_dir()?.unwrap_or_else(env::temp_dir);
            let parent = isolated_state_dir(&parent, &desktop_home()?)?;
            DirBuilder::new().recursive(true).mode(0o700).create(&parent)?;
            tempfile::Builder::new().prefix("hrafn-test-").tempdir_in(parent)
        })();
    }
    ROOT.with(|root| match root {
        Ok(dir) => Ok(dir.path().to_owned()),
        Err(error) => Err(io::Error::new(error.kind(), error.to_string())),
    })
}

#[derive(Clone)]
pub(super) struct StateStore {
    path: PathBuf,
    writer: Arc<Mutex<StateWriter>>,
}

struct StateWriter {
    _file_lock: File,
    saved_generation: u64,
}

impl StateStore {
    pub fn open(root: &Path, port: u16, session: Uuid) -> io::Result<(Self, SessionState)> {
        let directory = root.join(format!("127.0.0.1-{port}"));
        Self::open_file(directory.join(format!("{session}.json")))
    }

    pub fn open_offline(key: &str) -> io::Result<(Self, SessionState)> {
        Self::open_file(state_root()?.join("offline").join(format!("{key}.json")))
    }

    fn open_file(path: PathBuf) -> io::Result<(Self, SessionState)> {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(path.parent().expect("Desktop state directory"))?;
        let file_lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(path.with_extension("lock"))?;
        file_lock.try_lock().map_err(io::Error::other)?;
        let state = match fs::read(&path) {
            Ok(contents) => serde_json::from_slice::<SessionState>(&contents)
                .ok()
                .filter(|state| {
                    state.schema_version == 1
                        && state.pending.iter().all(|pending| {
                            serde_json::from_str::<SubmittedMessage>(&pending.body).is_ok()
                        })
                })
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidData, "Unsupported Desktop state")
                })?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => SessionState::default(),
            Err(error) => return Err(error),
        };
        let writer = Arc::new(Mutex::new(StateWriter {
            _file_lock: file_lock,
            saved_generation: 0,
        }));
        Ok((Self { path, writer }, state))
    }

    pub fn save(&self, generation: u64, state: &SessionState) -> io::Result<()> {
        let mut writer = self.writer.lock().expect("Desktop state writer");
        // A receipt flush or a send can overtake the background draft write.
        if writer.saved_generation >= generation {
            return Ok(());
        }
        let temporary = self.path.with_extension("tmp");
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&temporary)?;
        serde_json::to_writer(&mut file, state)?;
        file.flush()?;
        file.sync_all()?;
        fs::rename(&temporary, &self.path)?;
        File::open(self.path.parent().expect("state directory"))?.sync_all()?;
        writer.saved_generation = generation;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        annotation::{Annotation, Direction, HOUR, Price},
        api::ChartKey,
    };
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn tests_save_offline_drafts_in_private_directories() {
        let root = state_root().unwrap();
        let parent = configured_state_dir()
            .unwrap()
            .unwrap_or_else(env::temp_dir);
        assert_eq!(root.parent().unwrap(), parent.canonicalize().unwrap());
        let other = std::thread::spawn(state_root).join().unwrap().unwrap();
        assert_ne!(root, other);
        let (store, mut session) = StateStore::open_offline("draft-safety").unwrap();
        session.draft.replace("isolation probe".into(), None);
        store.save(1, &session).unwrap();
        assert!(root.join("offline/draft-safety.json").is_file());
        drop(store);
        assert_eq!(
            StateStore::open_offline("draft-safety").unwrap().1.draft,
            session.draft
        );
    }

    #[test]
    fn isolation_rejects_daily_state_and_symlink_aliases() {
        let home = tempfile::tempdir().unwrap();
        let daily = home.path().join(DAILY_STATE);
        fs::create_dir_all(&daily).unwrap();
        let link = home.path().join("alias");
        std::os::unix::fs::symlink(&daily, &link).unwrap();
        for root in [&daily, &link, &link.join("new")] {
            assert!(isolated_state_dir(root, home.path()).is_err());
        }
        assert!(!daily.join("new").exists());
        assert!(isolated_state_dir(&home.path().join(PREVIEW_STATE), home.path()).is_ok());
    }

    struct TestDirectory(PathBuf);
    impl Drop for TestDirectory {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn private_reference_survives_restart_and_late_receipt_preserves_new_target() {
        use crate::api::DialoguePart;
        let root = TestDirectory(env::temp_dir().join(Uuid::new_v4().to_string()));
        let session = Uuid::new_v4();
        let (store, mut state) = StateStore::open(&root.0, 18000, session).unwrap();
        let parent = DialogueReference {
            event_ref: Uuid::new_v4(),
            part: DialoguePart::Question,
        };
        state.draft.replace("继续".into(), None);
        state.draft.set_reply_to(Some(parent));
        let body = serde_json::json!({"text":"继续", "reply_to":parent}).to_string();
        let request = state.queue_submission(body.clone()).unwrap().request_id;
        store.save(1, &state).unwrap();
        drop(store);
        let (_, mut restored) = StateStore::open(&root.0, 18000, session).unwrap();
        assert_eq!(restored.draft.reply_to, Some(parent));
        assert_eq!(restored.pending[0].body, body);
        assert_eq!(restored.pending[0].message().reply_to, Some(parent));
        assert!(
            StateStore::open(&root.0, 18000, Uuid::new_v4())
                .unwrap()
                .1
                .draft
                .reply_to
                .is_none()
        );
        restored.draft.set_reply_to(None);
        assert_eq!(restored.draft.text, "继续");
        let reply = DialogueReference {
            part: DialoguePart::Reply,
            ..parent
        };
        restored.draft.set_reply_to(Some(reply));
        assert!(!restored.reconcile_receipt(request, false).unwrap().1);
        assert_eq!(restored.draft.reply_to, Some(reply));
        assert!(state.reconcile_receipt(request, false).unwrap().1);
        assert_eq!(
            state.draft,
            Draft {
                revision: state.draft.revision,
                ..Default::default()
            }
        );
    }

    #[test]
    fn restart_restores_original_body_and_draft_only_for_its_backend_and_session() {
        let root =
            TestDirectory(env::temp_dir().join(format!("hrafn-desktop-state-{}", Uuid::new_v4())));
        let session = Uuid::new_v4();
        let (store, mut state) = StateStore::open(&root.0, 18000, session).unwrap();
        let cutoff = 1_798_192_800_000;
        let mark = Annotation::Position(crate::annotation::Position {
            direction: Direction::Long,
            start_ms: cutoff - HOUR,
            end_ms: cutoff,
            entry: Price::from_dollars(90000),
            take_profit: Price::from_dollars(93000),
            stop_loss: Price::from_dollars(89000),
        });
        let discussion = Discussion::btc(cutoff, vec![mark]);
        state
            .draft
            .replace("半句中文".into(), Some(discussion.clone()));
        let body = serde_json::json!({"text":"半句中文", "discussion":discussion}).to_string();
        let pending = state.queue_submission(body.clone()).unwrap();
        assert!(state.queue_submission(body).is_none());
        store.save(2, &state).unwrap();
        store.save(1, &SessionState::default()).unwrap();
        assert_eq!(
            fs::metadata(&store.path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(store.path.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        assert!(StateStore::open(&root.0, 18000, session).is_err());
        drop(store);

        let (restored_store, mut restored) = StateStore::open(&root.0, 18000, session).unwrap();
        assert_eq!(restored, state);
        assert_eq!(restored.pending[0].message().discussion, Some(discussion));
        assert_eq!(
            StateStore::open(&root.0, 18001, session).unwrap().1,
            SessionState::default()
        );
        assert_eq!(
            StateStore::open(&root.0, 18000, Uuid::new_v4()).unwrap().1,
            SessionState::default()
        );
        assert!(
            restored
                .reconcile_receipt(pending.request_id, false)
                .unwrap()
                .1
        );
        restored_store.save(1, &restored).unwrap();
        drop(restored_store);
        let (_, restored_again) = StateStore::open(&root.0, 18000, session).unwrap();
        assert!(restored_again.pending.is_empty());
        assert!(restored_again.draft.text.is_empty());
    }

    #[test]
    fn legacy_and_partial_chart_files_keep_the_same_pending_draft_revision() {
        let mut state = SessionState::default();
        let discussion = Discussion::btc(
            1_798_192_800_000,
            vec![Annotation::Horizontal {
                start_ms: 1_798_192_800_000 - HOUR,
                price: Price::from_dollars(53_000),
            }],
        );
        state.draft.replace("原讨论".into(), Some(discussion));
        let body =
            serde_json::json!({"text": state.draft.text, "discussion": state.draft.discussion});
        let pending = state.queue_submission(body.to_string()).unwrap();
        let mut legacy = serde_json::to_value(&state).unwrap();
        legacy.as_object_mut().unwrap().remove("chart_workspace");
        let restored: SessionState = serde_json::from_value(legacy.clone()).unwrap();
        assert_eq!(restored, state);

        legacy["chart_workspace"] = serde_json::json!({
            "active_interval_ms": HOUR,
            "layout": {"chat_hidden": true},
            "charts": {"3600000": {"preferences": {"show_volume": true}}, "14400000": null}
        });
        let mut restored: SessionState = serde_json::from_value(legacy).unwrap();
        assert_eq!(restored.draft, state.draft);
        assert_eq!(restored.pending, state.pending);
        assert_eq!(
            restored.chart_workspace.active_key(),
            Some(ChartKey::default())
        );
        assert!(
            restored
                .chart_workspace
                .charts
                .contains_key(&ChartKey::default())
        );
        assert_eq!(restored.chart_workspace.charts.len(), 1);
        assert!(restored.has_pending_draft());
        assert!(
            restored
                .reconcile_receipt(pending.request_id, false)
                .unwrap()
                .1
        );
        assert_eq!(restored.draft.discussion, None);
    }

    #[test]
    fn rejected_submission_keeps_original_marks_and_new_draft_across_restart() {
        let root = TestDirectory(
            env::temp_dir().join(format!("hrafn-desktop-rejection-{}", Uuid::new_v4())),
        );
        let session = Uuid::new_v4();
        let (store, mut state) = StateStore::open(&root.0, 18000, session).unwrap();
        let cutoff = 1_798_192_800_000;
        let mark = Annotation::Position(crate::annotation::Position {
            direction: Direction::Long,
            start_ms: cutoff - HOUR,
            end_ms: cutoff,
            entry: Price::from_dollars(90000),
            take_profit: Price::from_dollars(93000),
            stop_loss: Price::from_dollars(89000),
        });
        let discussion = Discussion::btc(cutoff, vec![mark]);
        let body = serde_json::json!({"text":"原问题 A", "discussion":discussion}).to_string();
        state
            .draft
            .replace("原问题 A".into(), Some(discussion.clone()));
        let request = state.queue_submission(body.clone()).unwrap().request_id;
        state.draft.replace("新草稿 B".into(), None);
        let rejection = "Hrafn API returned HTTP 400";
        assert!(state.set_rejection(request, Some(rejection.into())));
        store.save(1, &state).unwrap();
        drop(store);

        let (_, mut restored) = StateStore::open(&root.0, 18000, session).unwrap();
        let original = &restored.pending[0];
        assert_eq!(original.rejection.as_deref(), Some(rejection));
        assert_eq!(original.request_id, request);
        assert_eq!(original.body, body);
        assert_eq!(original.message().discussion, Some(discussion));
        assert_eq!(restored.draft.text, "新草稿 B");
        assert!(!restored.has_pending_draft());
        assert!(restored.set_rejection(request, None));
        assert!(!restored.reconcile_receipt(request, false).unwrap().1);
        assert_eq!(restored.draft.text, "新草稿 B");
    }

    #[test]
    fn expired_steer_keeps_its_draft_and_request_across_restart() {
        let root = state_root().unwrap();
        let session = Uuid::new_v4();
        let target = Uuid::new_v4();
        let text = "请先确认成交量";
        let body = super::super::build_steer_request(text, target).unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&body).unwrap(),
            serde_json::json!({"text":text, "steer_event_ref":target})
        );
        let (store, mut state) = StateStore::open(&root, 18000, session).unwrap();
        state.draft.replace(text.into(), None);
        let steer = state.queue_submission(body.clone()).unwrap();
        assert!(state.has_pending_draft());
        let error = "目标回复已结束或已不可插话（HTTP 409）";
        assert!(state.set_rejection(steer.request_id, Some(error.into())));
        store.save(1, &state).unwrap();
        drop(store);

        let (_, mut state) = StateStore::open(&root, 18000, session).unwrap();
        assert_eq!(state.draft.text, text);
        assert_eq!(state.pending.len(), 1);
        assert_eq!(state.pending[0].body, body);
        assert_eq!(state.pending[0].request_id, steer.request_id);
        assert_eq!(state.pending[0].message().steer_event_ref, Some(target));
        assert_eq!(state.pending[0].rejection.as_deref(), Some(error));

        let queued_body = serde_json::json!({"text":text}).to_string();
        let queued = state.queue_submission(queued_body).unwrap();
        assert_ne!(queued.request_id, steer.request_id);
        assert_eq!(queued.message().steer_event_ref, None);
        let (original, cleared) = state.reconcile_receipt(steer.request_id, false).unwrap();
        assert_eq!(original.body, body);
        assert!(!cleared);
        assert_eq!(state.draft.text, text);
        assert!(state.reconcile_receipt(queued.request_id, false).unwrap().1);
        assert!(state.draft.text.is_empty());
    }

    #[test]
    fn old_receipts_preserve_modified_or_composing_drafts_and_identical_new_questions() {
        let mut state = SessionState::default();
        let body = r#"{"text":"问题"}"#;
        state.draft.replace("问题".into(), None);
        let first = state.queue_submission(body.into()).unwrap();
        state.draft.replace("继续输入".into(), None);
        state.draft.replace("问题".into(), None);
        let second = state.queue_submission(body.into()).unwrap();
        assert_ne!(first.request_id, second.request_id);
        assert!(!state.reconcile_receipt(first.request_id, false).unwrap().1);
        assert_eq!(state.draft.text, "问题");
        assert!(state.reconcile_receipt(first.request_id, false).is_none());
        assert!(!state.reconcile_receipt(second.request_id, true).unwrap().1);
        assert_eq!(state.draft.text, "问题");
        assert!(state.pending.is_empty());
    }
}
