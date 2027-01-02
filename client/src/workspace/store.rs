use super::*;
use rusqlite::{Connection as Db, OptionalExtension, params};
use std::path::Path;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Undo {
    pub annotation_ref: Uuid,
    pub revision: u64,
    pub before: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Control {
    pub request_id: Uuid,
    pub submitted: Submitted,
    pub watch_ref: Uuid,
    pub expected_revision: u64,
    pub action: Action,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Stored {
    pub(super) cursor: Option<u64>,
    pub(super) remote: BTreeMap<Uuid, Item>,
    pub(super) local: BTreeMap<Uuid, Option<Value>>,
    pub(super) history: Vec<Undo>,
    pub(super) links: BTreeMap<Uuid, Submitted>,
    pub(super) control: Option<Control>,
    #[serde(default)]
    pub(super) hidden: std::collections::BTreeSet<Uuid>,
    #[serde(skip)]
    pub(super) pending: Vec<Edit>,
    #[serde(skip)]
    generation: i64,
    #[serde(skip)]
    pub(super) unsaved: Option<Uuid>,
}

/// Both the materialized workspace and the ordered queue must commit together.
pub trait Store {
    fn load(&mut self, scope: &Scope) -> Result<Stored, Error>;
    fn persist(&mut self, scope: &Scope, state: &Stored) -> Result<(), Error>;
}

pub struct Sqlite(Db);
impl Sqlite {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, Error> {
        let db = Db::open(path)?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS workspace_state (
            scope TEXT PRIMARY KEY, generation INTEGER NOT NULL, state TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS workspace_pending (
            scope TEXT NOT NULL, ordinal INTEGER NOT NULL, op_id TEXT NOT NULL, edit TEXT NOT NULL,
            PRIMARY KEY(scope,ordinal), UNIQUE(scope,op_id));",
        )?;
        Ok(Self(db))
    }
}

impl Store for Sqlite {
    fn load(&mut self, scope: &Scope) -> Result<Stored, Error> {
        let key = serde_json::to_string(scope)?;
        let tx = self.0.transaction()?;
        let row: Option<(i64, String)> = tx
            .query_row(
                "SELECT generation,state FROM workspace_state WHERE scope=?1",
                [&key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((generation, body)) = row else {
            return Ok(Stored::default());
        };
        let mut state: Stored = serde_json::from_str(&body)?;
        state.generation = generation;
        let mut query =
            tx.prepare("SELECT edit FROM workspace_pending WHERE scope=?1 ORDER BY ordinal")?;
        for row in query.query_map([key], |r| r.get::<_, String>(0))? {
            state.pending.push(serde_json::from_str(&row?)?);
        }
        Ok(state)
    }
    fn persist(&mut self, scope: &Scope, state: &Stored) -> Result<(), Error> {
        let key = serde_json::to_string(scope)?;
        let tx = self.0.transaction()?;
        let body = serde_json::to_string(state)?;
        let count = if state.generation == 0 {
            tx.execute(
                "INSERT INTO workspace_state VALUES (?1,1,?2) ON CONFLICT(scope) DO NOTHING",
                params![key, body],
            )?
        } else {
            tx.execute("UPDATE workspace_state SET generation=generation+1,state=?2 WHERE scope=?1 AND generation=?3",params![key,body,state.generation])?
        };
        if count != 1 {
            return Err(Error::ConcurrentWrite);
        }
        tx.execute("DELETE FROM workspace_pending WHERE scope=?1", [&key])?;
        for (ordinal, edit) in state.pending.iter().enumerate() {
            tx.execute(
                "INSERT INTO workspace_pending VALUES (?1,?2,?3,?4)",
                params![
                    key,
                    ordinal,
                    edit.op_id.to_string(),
                    serde_json::to_string(edit)?
                ],
            )?;
        }
        tx.commit()?;
        // Exercise the crash window before the executor notifies Core::saved.
        #[cfg(feature = "commit-probe")]
        if let Some(op_id) = state.unsaved
            && state
                .pending
                .iter()
                .any(|e| e.op_id == op_id && e.status == Status::Pending)
            && std::env::var("HRAFN_EXIT_AFTER_COMMIT").ok().as_deref()
                == Some(op_id.to_string().as_str())
        {
            std::process::abort();
        }
        Ok(())
    }
}

impl Stored {
    pub(super) fn mark_saved(&mut self) {
        self.generation += 1;
    }
}

/// The executor drains local intents synchronously. Only HTTP crosses the platform boundary.
pub struct Runtime<S = Sqlite> {
    core: Core,
    store: S,
}
impl Runtime<Sqlite> {
    pub fn open(path: impl AsRef<Path>, scope: Scope) -> Result<Self, Error> {
        Self::new(Sqlite::open(path)?, scope)
    }
}
impl<S: Store> Runtime<S> {
    pub fn new(mut store: S, scope: Scope) -> Result<Self, Error> {
        let state = store.load(&scope)?;
        Ok(Self {
            core: Core::new(scope, Uuid::new_v4(), state),
            store,
        })
    }
    pub fn scope(&self) -> &Scope {
        self.core.scope()
    }
    pub fn view(&self) -> View {
        self.core.view()
    }
    /// The host's chart history also includes styling, attachments and edits in
    /// other views. Only the matching workspace entry can supply a compensation.
    pub fn matches_drawing_undo(&self, id: Uuid, restored: Option<Annotation>) -> bool {
        self.core.matches_drawing_undo(id, restored)
    }
    /// Read only the local board paired with this device, database and subject.
    pub fn load_local_drawings(&mut self, instrument: Instrument) -> Result<Event, Error> {
        if self.scope().session_ref.is_nil() || self.view().access != Access::Authorized {
            return Err(Error::Unavailable);
        }
        let mut scope = self.scope().clone();
        scope.session_ref = Uuid::nil();
        let local = self.store.load(&scope)?;
        let edits = local
            .local
            .into_iter()
            .filter_map(|(id, value)| {
                let value = value?;
                (value.instrument == instrument).then(|| (Uuid::new_v4(), id, value))
            })
            .collect();
        Ok(Event::ImportLocal(edits))
    }
    pub fn dispatch(&mut self, event: Event) -> Result<Option<Effect>, Error> {
        // Never publish an advanced cursor if the transaction installing its page failed.
        let mut previous = matches!(event, Event::Response(_)).then(|| self.core.state().clone());
        let mut intent = self.core.update(event)?;
        loop {
            match intent {
                Intent::Idle => return Ok(None),
                Intent::Http(effect) => return Ok(Some(effect)),
                Intent::Persist => {
                    if let Err(error) = self.store.persist(self.core.scope(), self.core.state()) {
                        if let Some(old) = previous {
                            self.core.restore_after_read_failure(old);
                        } else {
                            self.core.save_failed();
                        }
                        return Err(error);
                    }
                    previous = None;
                    intent = self.core.saved();
                }
            }
        }
    }
}
