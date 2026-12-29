use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default)]
pub(super) struct SessionMetadata {
    pub name: Option<String>,
    pub pinned: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_dock: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub study_exports: Vec<super::super::resources::StudyExport>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub favorite: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    pub archived: bool,
    pub latest_activity_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub personal_read_seq: Option<i64>,
}

#[derive(Deserialize, Serialize)]
pub(super) struct NavigationState {
    version: u8,
    pub sessions: BTreeMap<String, SessionMetadata>,
    #[serde(default)]
    pub last_open: BTreeMap<u16, uuid::Uuid>,
    #[serde(default)]
    pub configured_open: BTreeMap<u16, uuid::Uuid>,
    #[serde(default)]
    pub offline_open: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar_width: Option<u16>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub dock_auto_hide: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub workspace_follow_disabled: bool,
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    pub collapsed: std::collections::BTreeSet<String>,
}

impl Default for NavigationState {
    fn default() -> Self {
        Self {
            version: 1,
            sessions: BTreeMap::new(),
            last_open: BTreeMap::new(),
            configured_open: BTreeMap::new(),
            offline_open: None,
            sidebar_width: None,
            dock_auto_hide: false,
            workspace_follow_disabled: false,
            collapsed: Default::default(),
        }
    }
}

impl NavigationState {
    pub fn get(&self, id: &str) -> Option<&SessionMetadata> {
        self.sessions.get(id)
    }
}

pub(super) struct NavigationStore {
    path: PathBuf,
}

impl NavigationStore {
    pub fn open(root: &Path) -> io::Result<(Self, NavigationState)> {
        let store = Self {
            path: root.join("session-navigation.json"),
        };
        let state = store.read()?;
        Ok((store, state))
    }

    fn read(&self) -> io::Result<NavigationState> {
        match fs::read(&self.path) {
            Ok(contents) => {
                let state: NavigationState = serde_json::from_slice(&contents)?;
                if state.version != 1 {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "Unsupported session navigation state",
                    ));
                }
                Ok(state)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(NavigationState::default()),
            Err(error) => Err(error),
        }
    }

    pub fn update(&self, update: impl FnOnce(&mut NavigationState)) -> io::Result<NavigationState> {
        let directory = self.path.parent().expect("navigation state directory");
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(directory)?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(self.path.with_extension("lock"))?;
        lock.try_lock().map_err(io::Error::other)?;
        // Merge under the lock so independent Desktop processes can update different Sessions.
        let mut state = self.read()?;
        update(&mut state);
        let temporary = self.path.with_extension("tmp");
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&temporary)?;
        serde_json::to_writer(&mut file, &state)?;
        file.flush()?;
        file.sync_all()?;
        fs::rename(&temporary, &self.path)?;
        File::open(directory)?.sync_all()?;
        Ok(state)
    }
}
