-- hrafn fresh-database bootstrap; Node 22+ node:sqlite (SQLite JSON support).
-- Every connection sets AND reads back these pragmas before using transactions.
-- 5000ms is a configurable initial busy timeout, NOT a tuned production value.
-- Every application write uses BEGIN IMMEDIATE. Retry SQLITE_BUSY by rolling
-- back and retrying the whole local transaction; never retry an exchange send.
-- Never hold a transaction across network/model I/O. All times are UTC epoch ms.
-- Financial values, including nested JSON values, are decimal STRINGS, never
-- binary floating point. Boundary schemas validate decimal grammar/precision.
-- SQLite has no GRANT: role/auth/generation checks are application transaction
-- guards + CAS, not database roles. core writes business/tool effects and success
-- results atomically; agent writes its run/step/checkpoint, input incorporation
-- and own claim fields. reconciler may independently persist observations,
-- orders/fills/attempt reconciliation and required Inbox/Outbox follow-up.
-- No lease is external fencing. Binding release requires actual sender shutdown.
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA journal_mode;
PRAGMA synchronous;
-- foreign_keys and recursive_triggers are mandatory PER CONNECTION, including
-- reopen/pool/reconciler connections. Reject a connection unless both read back 1.
-- Without recursive_triggers, REPLACE skips DELETE guards; DDL cannot prevent
-- a caller from disabling connection safety pragmas. Configure before any SQL.
PRAGMA foreign_keys = ON;
PRAGMA recursive_triggers = ON;
PRAGMA foreign_keys;
PRAGMA recursive_triggers;
PRAGMA busy_timeout = 5000;
BEGIN IMMEDIATE;

CREATE TABLE trading_systems (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('draft','active','archived')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE system_versions (
    id TEXT PRIMARY KEY,
    system_id TEXT NOT NULL REFERENCES trading_systems(id),
    revision INTEGER NOT NULL CHECK (revision >= 1),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    definition_json TEXT NOT NULL CHECK (json_valid(definition_json)),
    applicability_json TEXT NOT NULL CHECK (json_valid(applicability_json)),
    approval_item_id TEXT NOT NULL REFERENCES proposal_items(id),
    created_at INTEGER NOT NULL,
    UNIQUE (system_id,revision),
    UNIQUE (id,system_id)
) STRICT;

CREATE TABLE trading_sessions (
    id TEXT PRIMARY KEY,
    system_id TEXT NOT NULL REFERENCES trading_systems(id),
    default_version_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('active','archived')),
    route_json TEXT NOT NULL CHECK (json_valid(route_json)),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    created_at INTEGER NOT NULL,
    archived_at INTEGER,
    UNIQUE (id,system_id),
    FOREIGN KEY (default_version_id,system_id) REFERENCES system_versions(id,system_id),
    CHECK ((status='active' AND archived_at IS NULL) OR
           (status='archived' AND archived_at IS NOT NULL AND archived_at >= created_at))
) STRICT;
CREATE UNIQUE INDEX one_active_session_per_system ON trading_sessions(system_id) WHERE status='active';

CREATE TABLE preferences (
    scope_key TEXT PRIMARY KEY,
    session_id TEXT REFERENCES trading_sessions(id),
    version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    language TEXT CHECK (length(language) BETWEEN 1 AND 64),
    timezone TEXT CHECK (length(timezone) BETWEEN 1 AND 64), ordinary_reminders INTEGER CHECK (ordinary_reminders IN (0,1)), default_connection TEXT CHECK (length(default_connection) BETWEEN 1 AND 128), timeout_ms INTEGER CHECK (timeout_ms BETWEEN 1 AND 300000), max_tokens INTEGER CHECK (max_tokens BETWEEN 1 AND 9007199254740991),
    CHECK ((scope_key='global' AND session_id IS NULL) OR
           (scope_key<>'global' AND session_id IS NOT NULL AND scope_key=session_id))
) STRICT;
CREATE TRIGGER preferences_no_delete BEFORE DELETE ON preferences BEGIN SELECT RAISE(ABORT,'preserve preference version'); END;

CREATE TABLE preference_requests (
    request_id TEXT PRIMARY KEY CHECK (length(request_id) BETWEEN 1 AND 128),
    fingerprint TEXT NOT NULL CHECK (length(fingerprint)=64),
    version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991)
) STRICT;
CREATE TRIGGER preference_requests_no_update BEFORE UPDATE ON preference_requests BEGIN SELECT RAISE(ABORT,'immutable preference request'); END;
CREATE TRIGGER preference_requests_no_delete BEFORE DELETE ON preference_requests BEGIN SELECT RAISE(ABORT,'preserve preference request'); END;

-- Each accepted write captures the new scoped snapshot and the previous value
-- of the one edited key. Inherited values are resolved from the source scope.
CREATE TABLE preference_changes (
    scope_key TEXT NOT NULL REFERENCES preferences(scope_key),
    version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    expected_version INTEGER NOT NULL CHECK (expected_version=version-1),
    request_id TEXT NOT NULL UNIQUE REFERENCES preference_requests(request_id),
    action TEXT NOT NULL CHECK (action IN ('set','clear')),
    key TEXT NOT NULL CHECK (key IN ('language','timezone','ordinary_reminders','default_connection','timeout_ms','max_tokens')),
    previous_value TEXT CHECK (length(previous_value) BETWEEN 1 AND 128),
    language TEXT CHECK (length(language) BETWEEN 1 AND 64),
    timezone TEXT CHECK (length(timezone) BETWEEN 1 AND 64),
    ordinary_reminders INTEGER CHECK (ordinary_reminders IN (0,1)),
    default_connection TEXT CHECK (length(default_connection) BETWEEN 1 AND 128),
    timeout_ms INTEGER CHECK (timeout_ms BETWEEN 1 AND 300000),
    max_tokens INTEGER CHECK (max_tokens BETWEEN 1 AND 9007199254740991),
    changed_at INTEGER NOT NULL CHECK (changed_at BETWEEN 0 AND 9007199254740991),
    PRIMARY KEY (scope_key,version),
    CHECK ((action='set')=(CASE key WHEN 'language' THEN language WHEN 'timezone' THEN timezone
        WHEN 'ordinary_reminders' THEN ordinary_reminders WHEN 'default_connection' THEN default_connection
        WHEN 'timeout_ms' THEN timeout_ms ELSE max_tokens END IS NOT NULL)),
    CHECK (key<>'ordinary_reminders' OR previous_value IN ('true','false')),
    CHECK (expected_version>0 OR previous_value IS NULL)
) STRICT;
CREATE TRIGGER preference_changes_match_write BEFORE INSERT ON preference_changes BEGIN
  SELECT RAISE(ABORT,'preference change does not match write')
  WHERE NOT EXISTS (SELECT 1 FROM preferences p JOIN preference_requests r ON r.request_id=NEW.request_id
    WHERE p.scope_key=NEW.scope_key AND p.version=NEW.version AND r.version=NEW.version
      AND p.language IS NEW.language AND p.timezone IS NEW.timezone AND p.ordinary_reminders IS NEW.ordinary_reminders
      AND p.default_connection IS NEW.default_connection AND p.timeout_ms IS NEW.timeout_ms AND p.max_tokens IS NEW.max_tokens);
END;
CREATE TRIGGER preference_changes_no_update BEFORE UPDATE ON preference_changes BEGIN SELECT RAISE(ABORT,'immutable preference change'); END;
CREATE TRIGGER preference_changes_no_delete BEFORE DELETE ON preference_changes BEGIN SELECT RAISE(ABORT,'preserve preference change'); END;

-- Runtime ownership is independent of trading identity. No synthetic Session.
CREATE TABLE conversation_scopes (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('general','session')),
    session_id TEXT UNIQUE REFERENCES trading_sessions(id),
    created_at INTEGER NOT NULL,
    CHECK ((kind='general' AND session_id IS NULL) OR
           (kind='session' AND session_id IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX one_general_scope ON conversation_scopes(kind) WHERE kind='general';
CREATE TRIGGER scopes_no_update BEFORE UPDATE ON conversation_scopes BEGIN SELECT RAISE(ABORT,'immutable conversation scope'); END;
CREATE TRIGGER scopes_no_delete BEFORE DELETE ON conversation_scopes BEGIN SELECT RAISE(ABORT,'preserve conversation scope'); END;

CREATE TABLE trading_episodes (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    system_id TEXT NOT NULL,
    pinned_version_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('ongoing','ended')),
    attribution_record_id TEXT NOT NULL REFERENCES context_records(id),
    closure_record_id TEXT REFERENCES context_records(id),
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    UNIQUE (id,session_id),
    FOREIGN KEY (session_id,system_id) REFERENCES trading_sessions(id,system_id),
    FOREIGN KEY (pinned_version_id,system_id) REFERENCES system_versions(id,system_id),
    CHECK ((status='ongoing' AND finished_at IS NULL AND closure_record_id IS NULL) OR
           (status='ended' AND finished_at IS NOT NULL AND finished_at >= started_at AND closure_record_id IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX one_ongoing_episode_per_session ON trading_episodes(session_id) WHERE status='ongoing';

CREATE TABLE accounts (
    id TEXT PRIMARY KEY,
    exchange TEXT NOT NULL CHECK (exchange IN ('hyperliquid','backpack')),
    network TEXT NOT NULL,
    external_account_id TEXT NOT NULL,
    credential_config_ref TEXT NOT NULL,
    capabilities_json TEXT NOT NULL CHECK (json_valid(capabilities_json)),
    -- Explicit read grant survives unbinding; authenticated adapters enforce it.
    read_authorization_json TEXT NOT NULL CHECK (json_valid(read_authorization_json)),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    created_at INTEGER NOT NULL,
    UNIQUE (exchange,network,external_account_id)
) STRICT;

CREATE TABLE account_bindings (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    session_id TEXT NOT NULL REFERENCES trading_sessions(id),
    approval_item_id TEXT NOT NULL REFERENCES proposal_items(id),
    unbind_item_id TEXT REFERENCES proposal_items(id),
    binding_generation INTEGER NOT NULL CHECK (binding_generation >= 1),
    status TEXT NOT NULL CHECK (status IN ('active','closing','closed')),
    opened_at INTEGER NOT NULL,
    closing_at INTEGER,
    closed_at INTEGER,
    sender_stopped_record_id TEXT REFERENCES context_records(id),
    release_record_id TEXT REFERENCES context_records(id),
    UNIQUE (id,account_id,session_id),
    UNIQUE (account_id,binding_generation),
    CHECK ((status='active' AND closing_at IS NULL AND closed_at IS NULL) OR
           (status='closing' AND closing_at IS NOT NULL AND closed_at IS NULL) OR
           (status='closed' AND closing_at IS NOT NULL AND closed_at IS NOT NULL
             AND sender_stopped_record_id IS NOT NULL AND release_record_id IS NOT NULL)),
    CHECK (closing_at IS NULL OR closing_at >= opened_at),
    CHECK (closed_at IS NULL OR closed_at >= closing_at)
) STRICT;
CREATE UNIQUE INDEX one_open_binding_per_account ON account_bindings(account_id) WHERE closed_at IS NULL;
CREATE UNIQUE INDEX one_open_binding_per_session ON account_bindings(session_id) WHERE closed_at IS NULL;

CREATE TABLE proposals (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES trading_sessions(id),
    status TEXT NOT NULL CHECK (status IN ('draft','presented','decided','deferred','superseded','closed')),
    created_at INTEGER NOT NULL,
    UNIQUE (id,session_id)
) STRICT;

CREATE TABLE proposal_items (
    id TEXT PRIMARY KEY,
    proposal_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    system_id TEXT NOT NULL,
    episode_id TEXT,
    pinned_version_id TEXT,
    account_id TEXT REFERENCES accounts(id),
    kind TEXT NOT NULL CHECK (kind IN ('order','system_version','account_bind','account_unbind','discussion_timer','arrangement')),
    intent_json TEXT NOT NULL CHECK (json_valid(intent_json)),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    status TEXT NOT NULL CHECK (status IN ('proposed','approved','rejected','deferred','superseded','executing','completed','failed')),
    approval_decision_id TEXT,
    approved_view_id TEXT,
    superseded_by_view_id TEXT,
    -- Replacement mapping is in the new immutable view; supports split/merge.
    execution_json TEXT CHECK (execution_json IS NULL OR json_valid(execution_json)),
    created_at INTEGER NOT NULL,
    UNIQUE (id,proposal_id,session_id),
    UNIQUE (id,account_id,session_id),
    FOREIGN KEY (proposal_id,session_id) REFERENCES proposals(id,session_id),
    FOREIGN KEY (session_id,system_id) REFERENCES trading_sessions(id,system_id),
    FOREIGN KEY (episode_id,session_id) REFERENCES trading_episodes(id,session_id),
    FOREIGN KEY (pinned_version_id,system_id) REFERENCES system_versions(id,system_id),
    FOREIGN KEY (approval_decision_id,approved_view_id,id,proposal_id,session_id)
      REFERENCES proposal_decision_items(decision_id,view_id,item_id,proposal_id,session_id),
    FOREIGN KEY (approved_view_id,id,proposal_id,session_id)
      REFERENCES proposal_view_items(view_id,item_id,proposal_id,session_id),
    FOREIGN KEY (superseded_by_view_id,proposal_id,session_id) REFERENCES proposal_views(id,proposal_id,session_id),
    CHECK (status<>'superseded' OR superseded_by_view_id IS NOT NULL),
    CHECK ((approval_decision_id IS NULL) = (approved_view_id IS NULL)),
    CHECK (status NOT IN ('approved','executing','completed') OR approval_decision_id IS NOT NULL),
    CHECK (kind NOT IN ('order','account_bind','account_unbind') OR account_id IS NOT NULL)
) STRICT;

CREATE TABLE proposal_views (
    id TEXT PRIMARY KEY,
    proposal_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    display_json TEXT NOT NULL CHECK (json_valid(display_json)),
    sealed_at INTEGER CHECK (sealed_at IS NULL OR sealed_at >= created_at),
    calculation_basis_json TEXT NOT NULL CHECK (json_valid(calculation_basis_json)),
    replacement_map_json TEXT NOT NULL CHECK (json_valid(replacement_map_json) AND json_type(replacement_map_json)='array'),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    created_at INTEGER NOT NULL,
    UNIQUE (proposal_id,revision),
    UNIQUE (id,proposal_id,session_id),
    FOREIGN KEY (proposal_id,session_id) REFERENCES proposals(id,session_id)
) STRICT;

CREATE TABLE proposal_view_items (
    view_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    proposal_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    PRIMARY KEY (view_id,item_id),
    UNIQUE (view_id,ordinal),
    UNIQUE (view_id,item_id,proposal_id,session_id),
    FOREIGN KEY (view_id,proposal_id,session_id) REFERENCES proposal_views(id,proposal_id,session_id),
    FOREIGN KEY (item_id,proposal_id,session_id) REFERENCES proposal_items(id,proposal_id,session_id)
) STRICT;

-- Stable request identity, not input_id, deduplicates decisions. One real user
-- message can legitimately decide multiple views. Replays return stored result.
CREATE TABLE proposal_decisions (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    view_id TEXT NOT NULL,
    proposal_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    input_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('approve','reject','defer')),
    outcome TEXT NOT NULL CHECK (outcome IN ('accepted','rejected')),
    selection_count INTEGER NOT NULL CHECK (selection_count >= 1),
    first_selected_item_id TEXT NOT NULL,
    -- accepted means the requested action was accepted, not necessarily approval.
    principal_json TEXT NOT NULL CHECK (json_valid(principal_json)),
    result_json TEXT NOT NULL CHECK (json_valid(result_json)),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    created_at INTEGER NOT NULL,
    UNIQUE (id,view_id,proposal_id,session_id),
    UNIQUE (id,selection_count),
    FOREIGN KEY (view_id,proposal_id,session_id) REFERENCES proposal_views(id,proposal_id,session_id),
    FOREIGN KEY (input_id) REFERENCES inbox_events(id),
    FOREIGN KEY (id,first_selected_item_id) REFERENCES proposal_decision_items(decision_id,item_id)
      DEFERRABLE INITIALLY DEFERRED
) STRICT;

-- Insert decision and its complete membership in one BEGIN IMMEDIATE txn.
-- Deferred anchor prevents an empty decision even when no approval is applied.
CREATE TABLE proposal_decision_items (
    decision_id TEXT NOT NULL,
    view_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    proposal_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    selection_count INTEGER NOT NULL CHECK (selection_count >= 1 AND ordinal < selection_count),
    next_ordinal INTEGER GENERATED ALWAYS AS
      (CASE WHEN ordinal+1<selection_count THEN ordinal+1 ELSE NULL END) STORED,
    PRIMARY KEY (decision_id,item_id),
    UNIQUE (decision_id,ordinal),
    FOREIGN KEY (decision_id,selection_count) REFERENCES proposal_decisions(id,selection_count),
    -- Deferred ordinal chain requires the entire fixed selection at COMMIT.
    FOREIGN KEY (decision_id,next_ordinal) REFERENCES proposal_decision_items(decision_id,ordinal)
      DEFERRABLE INITIALLY DEFERRED,
    UNIQUE (decision_id,view_id,item_id,proposal_id,session_id),
    FOREIGN KEY (decision_id,view_id,proposal_id,session_id)
      REFERENCES proposal_decisions(id,view_id,proposal_id,session_id),
    FOREIGN KEY (view_id,item_id,proposal_id,session_id)
      REFERENCES proposal_view_items(view_id,item_id,proposal_id,session_id)
) STRICT;

CREATE TABLE order_attempts (
    id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    item_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    client_order_id TEXT NOT NULL,
    -- Host-derived semantic child operation within immutable ItemRef. Stable
    -- across technical retries; a changed client ID cannot create another send.
    operation_key TEXT NOT NULL,
    request_json TEXT NOT NULL CHECK (json_valid(request_json)),
    calculation_record_id TEXT NOT NULL REFERENCES context_records(id),
    receipt_record_id TEXT REFERENCES context_records(id),
    status TEXT NOT NULL CHECK (status IN ('prepared','running','succeeded','failed','response_lost')),
    reconciliation_outcome TEXT CHECK (reconciliation_outcome IS NULL OR reconciliation_outcome IN ('succeeded','failed','not_applied','unknown')),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    created_at INTEGER NOT NULL,
    sent_at INTEGER,
    finished_at INTEGER,
    manual_review_requested_at INTEGER,
    UNIQUE (account_id,client_order_id),
    UNIQUE (item_id,operation_key),
    UNIQUE (id,account_id,session_id),
    FOREIGN KEY (item_id,account_id,session_id) REFERENCES proposal_items(id,account_id,session_id),
    FOREIGN KEY (binding_id,account_id,session_id) REFERENCES account_bindings(id,account_id,session_id),
    CHECK ((status IN ('prepared','running','response_lost') AND finished_at IS NULL) OR
           (status IN ('succeeded','failed') AND finished_at IS NOT NULL)),
    -- sent_at records local send initiation, not proof of exchange receipt.
    CHECK (status<>'succeeded' OR receipt_record_id IS NOT NULL),
    CHECK (sent_at IS NULL OR sent_at >= created_at),
    CHECK (finished_at IS NULL OR finished_at >= created_at)
) STRICT;

-- Namespace is the exchange-required identity scope (e.g. market/product).
-- An account already fixes exchange/network/subaccount; no time/price hashes.
CREATE TABLE orders (
    id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    account_id TEXT NOT NULL REFERENCES accounts(id),
    exchange_namespace TEXT NOT NULL,
    exchange_order_id TEXT NOT NULL,
    attempt_id TEXT,
    -- hrafn: original sending Session. External fact: initially NULL; first human
    -- review may assign business Session S1 without claiming hrafn submission.
    -- Core permits corrections only within assigned S1, never moving it to S2.
    origin_session_id TEXT REFERENCES trading_sessions(id),
    episode_id TEXT,
    attribution_source TEXT NOT NULL CHECK (attribution_source IN ('submission','user','exchange','unresolved')),
    attribution_record_id TEXT REFERENCES context_records(id),
    parent_order_id TEXT,
    native_relationship_json TEXT CHECK (native_relationship_json IS NULL OR json_valid(native_relationship_json)),
    status TEXT NOT NULL CHECK (status IN ('unknown','open','partially_filled','filled','cancelled','rejected','expired')),
    price TEXT,
    quantity TEXT,
    filled_quantity TEXT,
    last_observation_id TEXT NOT NULL REFERENCES context_records(id),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    exchange_updated_at INTEGER,
    recorded_at INTEGER NOT NULL,
    UNIQUE (account_id,exchange_namespace,exchange_order_id),
    UNIQUE (id,account_id),
    FOREIGN KEY (attempt_id,account_id,origin_session_id) REFERENCES order_attempts(id,account_id,session_id),
    FOREIGN KEY (parent_order_id,account_id) REFERENCES orders(id,account_id),
    FOREIGN KEY (episode_id,origin_session_id) REFERENCES trading_episodes(id,session_id),
    CHECK (attempt_id IS NULL OR origin_session_id IS NOT NULL),
    CHECK (episode_id IS NULL OR (origin_session_id IS NOT NULL AND attribution_record_id IS NOT NULL)),
    CHECK ((attribution_source='submission' AND attempt_id IS NOT NULL) OR attribution_source<>'submission')
) STRICT;

CREATE TABLE fills (
    id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    account_id TEXT NOT NULL REFERENCES accounts(id),
    exchange_namespace TEXT NOT NULL,
    exchange_fill_id TEXT NOT NULL,
    order_id TEXT,
    -- hrafn: original sending Session. External fact: initially NULL; first human
    -- review may assign business Session S1 without claiming hrafn submission.
    -- Core permits corrections only within assigned S1, never moving it to S2.
    origin_session_id TEXT REFERENCES trading_sessions(id),
    episode_id TEXT,
    attribution_source TEXT NOT NULL CHECK (attribution_source IN ('submission','user','exchange','unresolved')),
    attribution_record_id TEXT REFERENCES context_records(id),
    price TEXT NOT NULL,
    quantity TEXT NOT NULL,
    fee TEXT,
    fee_asset TEXT,
    observation_id TEXT NOT NULL REFERENCES context_records(id),
    executed_at INTEGER NOT NULL,
    recorded_at INTEGER NOT NULL,
    UNIQUE (account_id,exchange_namespace,exchange_fill_id),
    FOREIGN KEY (order_id,account_id) REFERENCES orders(id,account_id),
    FOREIGN KEY (episode_id,origin_session_id) REFERENCES trading_episodes(id,session_id),
    CHECK (episode_id IS NULL OR (origin_session_id IS NOT NULL AND attribution_record_id IS NOT NULL)),
    CHECK (attribution_source<>'submission' OR (order_id IS NOT NULL AND origin_session_id IS NOT NULL))
) STRICT;

CREATE TABLE watches (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    system_id TEXT NOT NULL,
    pinned_version_id TEXT NOT NULL,
    episode_id TEXT,
    proposal_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('observation','discussion_timer')),
    approval_item_id TEXT REFERENCES proposal_items(id),
    intent_json TEXT NOT NULL CHECK (json_valid(intent_json)),
    scope_json TEXT NOT NULL CHECK (json_valid(scope_json)),
    registration_json TEXT NOT NULL CHECK (json_valid(registration_json)),
    capability_status TEXT NOT NULL CHECK (capability_status IN ('unverified','available','degraded','unavailable')),
    status TEXT NOT NULL CHECK (status IN ('pending','active','interrupted','cancelled','completed','superseded')),
    next_due_at INTEGER,
    timezone TEXT,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    trigger_generation INTEGER NOT NULL DEFAULT 0 CHECK (trigger_generation >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    created_at INTEGER NOT NULL,
    finished_at INTEGER,
    FOREIGN KEY (session_id,system_id) REFERENCES trading_sessions(id,system_id),
    FOREIGN KEY (pinned_version_id,system_id) REFERENCES system_versions(id,system_id),
    FOREIGN KEY (episode_id,session_id) REFERENCES trading_episodes(id,session_id),
    FOREIGN KEY (proposal_id,session_id) REFERENCES proposals(id,session_id),
    CHECK (kind<>'discussion_timer' OR (approval_item_id IS NOT NULL AND proposal_id IS NOT NULL AND timezone IS NOT NULL)),
    CHECK (status<>'active' OR kind<>'discussion_timer' OR next_due_at IS NOT NULL),
    CHECK ((status IN ('cancelled','completed','superseded') AND finished_at IS NOT NULL) OR
           (status IN ('pending','active','interrupted') AND finished_at IS NULL))
) STRICT;
CREATE INDEX watches_due ON watches(next_due_at) WHERE status='active' AND next_due_at IS NOT NULL;

CREATE TABLE market_watch_state (
    watch_id TEXT PRIMARY KEY REFERENCES watches(id),
    checked_slot_ms INTEGER NOT NULL CHECK (checked_slot_ms >= 0),
    baseline_json TEXT CHECK (json_valid(baseline_json)),
    last_trigger_source_time_ms INTEGER CHECK (last_trigger_source_time_ms >= 0)
) STRICT;

CREATE TABLE context_records (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('evidence','correction','memory','recap','summary','observation','receipt','attribution','sender_stopped','binding_release','calculation')),
    session_id TEXT REFERENCES trading_sessions(id),
    account_id TEXT REFERENCES accounts(id),
    parent_id TEXT REFERENCES context_records(id),
    supersedes_id TEXT REFERENCES context_records(id),
    scope_json TEXT NOT NULL CHECK (json_valid(scope_json)),
    source TEXT NOT NULL,
    source_revision TEXT,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    content_json TEXT NOT NULL CHECK (json_valid(content_json)),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    observed_at INTEGER,
    created_at INTEGER NOT NULL,
    CHECK (parent_id IS NULL OR parent_id<>id),
    CHECK (supersedes_id IS NULL OR supersedes_id<>id)
) STRICT;

-- Typed endpoints; exactly one target. Source context retains original scope.
CREATE TABLE context_links (
    id TEXT PRIMARY KEY,
    source_record_id TEXT NOT NULL REFERENCES context_records(id),
    relation TEXT NOT NULL CHECK (relation IN ('supports','contradicts','derived_from','shared_with','depends_on')),
    target_record_id TEXT REFERENCES context_records(id),
    target_session_id TEXT REFERENCES trading_sessions(id),
    target_version_id TEXT REFERENCES system_versions(id),
    target_episode_id TEXT REFERENCES trading_episodes(id),
    target_item_id TEXT REFERENCES proposal_items(id),
    target_watch_id TEXT REFERENCES watches(id),
    created_at INTEGER NOT NULL,
    CHECK ((target_record_id IS NOT NULL)+(target_session_id IS NOT NULL)+
           (target_version_id IS NOT NULL)+(target_episode_id IS NOT NULL)+
           (target_item_id IS NOT NULL)+(target_watch_id IS NOT NULL)=1)
) STRICT;

CREATE TABLE agent_runs (
    id TEXT PRIMARY KEY,
    scope_id TEXT NOT NULL REFERENCES conversation_scopes(id),
    status TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
    claim_generation INTEGER NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
    lease_owner TEXT,
    lease_expires_at INTEGER,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER,
    error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
    schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version >= 1),
    UNIQUE (id,scope_id),
    CHECK ((lease_owner IS NULL)=(lease_expires_at IS NULL)),
    CHECK ((status='running' AND lease_owner IS NOT NULL AND claim_generation>0 AND started_at IS NOT NULL) OR
           (status<>'running' AND lease_owner IS NULL)),
    CHECK ((status IN ('queued','running') AND finished_at IS NULL) OR
           (status IN ('succeeded','failed','cancelled') AND finished_at IS NOT NULL AND finished_at>=created_at)),
    CHECK (lease_expires_at IS NULL OR lease_expires_at > started_at)
) STRICT;
CREATE UNIQUE INDEX one_live_run_per_scope ON agent_runs(scope_id) WHERE status IN ('queued','running');
CREATE INDEX runs_expired ON agent_runs(lease_expires_at) WHERE status='running';

CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('session_driver','context_compaction','recap','submit_order','reconcile_order','bind_account','unbind_account')),
    scope_id TEXT NOT NULL REFERENCES conversation_scopes(id),
    run_id TEXT,
    item_id TEXT REFERENCES proposal_items(id),
    attempt_id TEXT REFERENCES order_attempts(id),
    dedupe_key TEXT NOT NULL UNIQUE,
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    status TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','cancelled','dead_letter')),
    available_at INTEGER NOT NULL,
    claim_generation INTEGER NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
    lease_owner TEXT,
    lease_expires_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    max_attempts INTEGER NOT NULL CHECK (max_attempts >= 1),
    error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
    created_at INTEGER NOT NULL,
    finished_at INTEGER,
    FOREIGN KEY (run_id,scope_id) REFERENCES agent_runs(id,scope_id),
    CHECK ((lease_owner IS NULL)=(lease_expires_at IS NULL)),
    -- Conversation work borrows ONLY the Run claim; never a second mutable lease.
    CHECK ((kind='session_driver' AND claim_generation=0 AND lease_owner IS NULL) OR
           (kind<>'session_driver' AND run_id IS NULL AND
             ((status='running' AND claim_generation>0 AND lease_owner IS NOT NULL) OR
              (status<>'running' AND lease_owner IS NULL)))),
    CHECK (status<>'running' OR kind<>'session_driver' OR run_id IS NOT NULL),
    CHECK (kind NOT IN ('submit_order','bind_account','unbind_account') OR item_id IS NOT NULL),
    CHECK (kind<>'reconcile_order' OR attempt_id IS NOT NULL),
    CHECK ((status IN ('queued','running') AND finished_at IS NULL) OR
           (status IN ('succeeded','cancelled','dead_letter') AND finished_at IS NOT NULL AND finished_at>=created_at)),
    CHECK (lease_expires_at IS NULL OR lease_expires_at>created_at)
) STRICT;
CREATE UNIQUE INDEX one_live_scope_driver ON jobs(scope_id)
  WHERE kind='session_driver' AND status IN ('queued','running');
CREATE INDEX jobs_due ON jobs(available_at) WHERE status='queued';
CREATE INDEX jobs_expired ON jobs(lease_expires_at) WHERE status='running' AND kind<>'session_driver';
CREATE INDEX jobs_dead_letter ON jobs(finished_at) WHERE status='dead_letter';

CREATE TABLE agent_steps (
    id TEXT PRIMARY KEY,
    run_id TEXT REFERENCES agent_runs(id),
    background_job_id TEXT REFERENCES jobs(id),
    step_index INTEGER NOT NULL CHECK (step_index >= 0),
    kind TEXT NOT NULL CHECK (kind IN ('model','tool','final_reply','input_boundary','context')),
    status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed')),
    -- Host allocated ToolCallRef map, including final-reply persistence tools.
    tool_call_refs_json TEXT NOT NULL CHECK (json_valid(tool_call_refs_json)),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    created_at INTEGER NOT NULL,
    finished_at INTEGER,
    UNIQUE (run_id,step_index),
    UNIQUE (background_job_id,step_index),
    UNIQUE (id,run_id),
    UNIQUE (id,background_job_id),
    CHECK ((run_id IS NOT NULL)+(background_job_id IS NOT NULL)=1),
    CHECK ((status='running' AND finished_at IS NULL) OR
           (status IN ('succeeded','failed') AND finished_at IS NOT NULL AND finished_at>=created_at))
) STRICT;

CREATE TABLE checkpoints (
    id TEXT PRIMARY KEY,
    run_id TEXT REFERENCES agent_runs(id),
    background_job_id TEXT REFERENCES jobs(id),
    step_id TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK (sequence >= 1),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    state_json TEXT NOT NULL CHECK (json_valid(state_json)),
    created_at INTEGER NOT NULL,
    UNIQUE (run_id,sequence),
    UNIQUE (id,run_id),
    UNIQUE (background_job_id,sequence),
    CHECK ((run_id IS NOT NULL)+(background_job_id IS NOT NULL)=1),
    -- Separate FKs matter: a combined nullable owner tuple would skip checking.
    FOREIGN KEY (step_id,run_id) REFERENCES agent_steps(id,run_id),
    FOREIGN KEY (step_id,background_job_id) REFERENCES agent_steps(id,background_job_id)
) STRICT;

CREATE TABLE model_calls (
    id TEXT PRIMARY KEY,
    step_id TEXT NOT NULL REFERENCES agent_steps(id),
    -- Run model requests bind an immutable run_input checkpoint before dispatch.
    -- Background model requests do not consume a conversation input.
    input_checkpoint_id TEXT REFERENCES checkpoints(id),
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    request_json TEXT NOT NULL CHECK (json_valid(request_json)),
    response_json TEXT CHECK (response_json IS NULL OR json_valid(response_json)),
    error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
    status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','response_lost')),
    input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens>=0),
    output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens>=0),
    cached_tokens INTEGER CHECK (cached_tokens IS NULL OR cached_tokens>=0),
    latency_ms INTEGER CHECK (latency_ms IS NULL OR latency_ms>=0),
    cost TEXT,
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    created_at INTEGER NOT NULL,
    finished_at INTEGER,
    CHECK ((status='running' AND finished_at IS NULL) OR
           (status<>'running' AND finished_at IS NOT NULL AND finished_at>=created_at)),
    CHECK (status<>'succeeded' OR response_json IS NOT NULL)
) STRICT;

-- core registers before first execution. Host binds ID to step; agent does not
-- insert this table. Auth/schema rejection does not claim a business key.
-- Alias status describes technical resolution, not an independently mutable
-- business effect; readers obtain outcome/result from the canonical row.
-- Gateway rejects invalid/auth-failed inputs before registering any business key.
-- Host canonicalizes JSON (including recursive key order) and computes digest
-- from that canonical text before storage. Never trust a caller-supplied digest.
-- Alias equality requires BOTH canonical args_json bytes and digest equality.
CREATE TABLE tool_calls (
    id TEXT PRIMARY KEY,
    step_id TEXT NOT NULL REFERENCES agent_steps(id),
    -- Run calls bind the saved model response and its immutable active input.
    model_call_id TEXT REFERENCES model_calls(id),
    input_id TEXT REFERENCES inbox_events(id),
    host_call_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    args_digest TEXT NOT NULL,
    args_json TEXT NOT NULL CHECK (json_valid(args_json)),
    idempotency_key TEXT,
    canonical_call_id TEXT REFERENCES tool_calls(id),
    status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','response_lost')),
    result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
    error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
    claim_generation INTEGER NOT NULL CHECK (claim_generation >= 1),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    created_at INTEGER NOT NULL,
    finished_at INTEGER,
    UNIQUE (step_id,host_call_id),
    UNIQUE (tool_name,idempotency_key),
    CHECK (canonical_call_id IS NULL OR (canonical_call_id<>id AND idempotency_key IS NULL AND result_json IS NULL AND error_json IS NULL)),
    CHECK ((status='running' AND finished_at IS NULL) OR
           (status<>'running' AND finished_at IS NOT NULL AND finished_at>=created_at)),
    CHECK (status<>'succeeded' OR canonical_call_id IS NOT NULL OR result_json IS NOT NULL)
) STRICT;
CREATE INDEX tool_calls_step ON tool_calls(step_id);
CREATE INDEX tool_calls_input ON tool_calls(input_id) WHERE input_id IS NOT NULL;
CREATE TRIGGER tools_validate_host_input BEFORE INSERT ON tool_calls BEGIN
    SELECT CASE WHEN NEW.tool_name IN ('replace_proposal_items','record_order_confirmation',
      'record_system_confirmation','record_binding_confirmation','record_timer_confirmation',
      'record_input_processing','record_clarification_resolution','record_fact_attribution','record_evidence',
      'cancel_watch','replace_watch','cancel_discussion_timer') AND NEW.input_id IS NULL
    THEN RAISE(ABORT,'tool requires a durable host input') END;
    SELECT CASE WHEN NEW.input_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM inbox_events e JOIN agent_steps s ON s.run_id=e.run_id
      WHERE e.id=NEW.input_id AND s.id=NEW.step_id AND e.incorporated_checkpoint_id IS NOT NULL)
    THEN RAISE(ABORT,'host input must be incorporated in the tool step owner Run') END;
    SELECT CASE WHEN (NEW.tool_name IN ('replace_proposal_items','record_order_confirmation',
      'record_system_confirmation','record_binding_confirmation','record_timer_confirmation',
      'record_clarification_resolution','record_fact_attribution','cancel_discussion_timer') OR (NEW.tool_name='record_input_processing'
      AND json_extract(NEW.args_json,'$.kind')='blocking_clarification')) AND NOT EXISTS (
      SELECT 1 FROM inbox_events e WHERE e.id=NEW.input_id
        AND e.kind IN ('user_message','user_callback') AND e.principal_json IS NOT NULL)
    THEN RAISE(ABORT,'tool requires a current authenticated user input') END;
    SELECT CASE WHEN EXISTS (SELECT 1 FROM agent_steps WHERE id=NEW.step_id AND run_id IS NOT NULL)
      AND NOT EXISTS (
        SELECT 1 FROM model_calls m JOIN agent_steps ms ON ms.id=m.step_id
        JOIN agent_steps ts ON ts.run_id=ms.run_id
        JOIN checkpoints c ON c.id=m.input_checkpoint_id
        WHERE m.id=NEW.model_call_id AND ts.id=NEW.step_id AND m.status='succeeded'
          AND NEW.input_id IS json_extract(c.state_json,'$.active_input_ref')
          AND NOT EXISTS (SELECT 1 FROM model_calls later JOIN agent_steps ls ON ls.id=later.step_id
            JOIN checkpoints lc ON lc.id=later.input_checkpoint_id
            WHERE ls.run_id=ms.run_id AND lc.sequence>c.sequence))
    THEN RAISE(ABORT,'tool must bind the saved model call active input') END;
END;

CREATE TABLE run_events (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES agent_runs(id),
    sequence INTEGER NOT NULL CHECK (sequence >= 1),
    kind TEXT NOT NULL CHECK (kind IN ('run_started','input_incorporated','step_started','step_finished','tool_started','tool_finished','proposal_presented','final_reply','run_finished')),
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    created_at INTEGER NOT NULL,
    UNIQUE (run_id,sequence)
) STRICT;

CREATE TABLE inbox_events (
    id TEXT PRIMARY KEY,
    scope_id TEXT NOT NULL REFERENCES conversation_scopes(id),
    source TEXT NOT NULL,
    source_event_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('user_message','user_callback','watch','order_update','system')),
    seq INTEGER NOT NULL CHECK (seq >= 1),
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    principal_json TEXT CHECK (principal_json IS NULL OR json_valid(principal_json)),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    received_at INTEGER NOT NULL,
    run_id TEXT,
    incorporated_at INTEGER,
    incorporated_checkpoint_id TEXT,
    semantic_status TEXT NOT NULL CHECK (semantic_status IN ('pending','processed','needs_clarification','resolved')),
    needs_clarification INTEGER NOT NULL DEFAULT 0 CHECK (needs_clarification IN (0,1)),
    processing_json TEXT CHECK (processing_json IS NULL OR json_valid(processing_json)),
    clarification_json TEXT CHECK (clarification_json IS NULL OR json_valid(clarification_json)),
    clarification_message_id TEXT,
    processed_at INTEGER,
    resolved_by_event_id TEXT,
    resolution_json TEXT CHECK (resolution_json IS NULL OR json_valid(resolution_json)),
    resolved_at INTEGER,
    UNIQUE (source,source_event_id),
    UNIQUE (scope_id,seq),
    UNIQUE (id,scope_id),
    FOREIGN KEY (run_id,scope_id) REFERENCES agent_runs(id,scope_id),
    FOREIGN KEY (resolved_by_event_id,scope_id) REFERENCES inbox_events(id,scope_id),
    FOREIGN KEY (clarification_message_id,scope_id) REFERENCES outbox_messages(id,scope_id),
    FOREIGN KEY (incorporated_checkpoint_id,run_id) REFERENCES checkpoints(id,run_id),
    CHECK ((run_id IS NULL)=(incorporated_at IS NULL)),
    CHECK ((run_id IS NULL)=(incorporated_checkpoint_id IS NULL)),
    CHECK (semantic_status NOT IN ('needs_clarification','resolved') OR
           (kind='user_message' AND principal_json IS NOT NULL AND run_id IS NOT NULL)),
    CHECK ((semantic_status IN ('pending','needs_clarification') AND processed_at IS NULL) OR
           (semantic_status IN ('processed','resolved') AND processed_at IS NOT NULL AND processing_json IS NOT NULL)),
    CHECK (semantic_status NOT IN ('needs_clarification','resolved') OR
           (clarification_json IS NOT NULL AND clarification_message_id IS NOT NULL)),
    CHECK ((semantic_status='needs_clarification' AND needs_clarification=1) OR
           (semantic_status<>'needs_clarification' AND needs_clarification=0)),
    CHECK ((semantic_status='resolved' AND resolved_by_event_id IS NOT NULL AND resolution_json IS NOT NULL AND resolved_at IS NOT NULL) OR
           (semantic_status<>'resolved' AND resolved_by_event_id IS NULL AND resolution_json IS NULL AND resolved_at IS NULL))
) STRICT;
CREATE INDEX inbox_pending ON inbox_events(scope_id,seq) WHERE semantic_status='pending';
CREATE INDEX inbox_clarifications ON inbox_events(scope_id,seq) WHERE needs_clarification=1;

CREATE TABLE outbox_messages (
    id TEXT PRIMARY KEY,
    scope_id TEXT NOT NULL REFERENCES conversation_scopes(id),
    view_id TEXT REFERENCES proposal_views(id),
    operation TEXT NOT NULL DEFAULT 'send' CHECK (operation IN ('send','pin','edit','unpin')),
    health_revision INTEGER CHECK (health_revision IS NULL OR health_revision >= 1),
    -- Non-send operations reference this feature's original send, not arbitrary remote IDs.
    managed_send_id TEXT REFERENCES outbox_messages(id),
    remote_message_id TEXT,
    result_remote_message_id TEXT,
    dedupe_key TEXT NOT NULL UNIQUE,
    target_snapshot_json TEXT NOT NULL CHECK (json_valid(target_snapshot_json)),
    content_json TEXT NOT NULL CHECK (json_valid(content_json)),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    status TEXT NOT NULL CHECK (status IN ('queued','sending','response_lost','sent','dead_letter','cancelled')),
    next_attempt_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    claim_generation INTEGER NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
    lease_owner TEXT,
    lease_expires_at INTEGER,
    delivery_result_json TEXT CHECK (delivery_result_json IS NULL OR json_valid(delivery_result_json)),
    created_at INTEGER NOT NULL,
    finished_at INTEGER,
    CHECK ((lease_owner IS NULL)=(lease_expires_at IS NULL)),
    CHECK ((status='sending' AND lease_owner IS NOT NULL AND claim_generation>0) OR (status<>'sending' AND lease_owner IS NULL)),
    CHECK ((status IN ('queued','sending','response_lost') AND finished_at IS NULL) OR
           (status IN ('sent','dead_letter','cancelled') AND finished_at IS NOT NULL AND finished_at>=created_at)),
    UNIQUE (id,scope_id),
    CHECK ((operation='send' AND managed_send_id IS NULL AND remote_message_id IS NULL) OR
           (operation<>'send' AND managed_send_id IS NOT NULL AND remote_message_id IS NOT NULL AND health_revision IS NOT NULL)),
    CHECK (health_revision IS NULL OR view_id IS NULL),
    CHECK (status<>'sent' OR delivery_result_json IS NOT NULL),
    CHECK (status<>'sent' OR operation<>'send' OR health_revision IS NULL OR result_remote_message_id IS NOT NULL)
) STRICT;
CREATE INDEX outbox_due ON outbox_messages(next_attempt_at) WHERE status='queued';
CREATE INDEX outbox_expired ON outbox_messages(lease_expires_at) WHERE status='sending';

-- One feature's durable choice, not a generic configuration store. In-flight
-- operations and remote receipts live in Outbox, including superseded revisions.
CREATE TABLE health_settings (
    id INTEGER PRIMARY KEY CHECK (id=1),
    scope_id TEXT NOT NULL UNIQUE REFERENCES conversation_scopes(id),
    revision INTEGER NOT NULL CHECK (revision>=1),
    desired_enabled INTEGER NOT NULL CHECK (desired_enabled IN (0,1)),
    target_snapshot_json TEXT NOT NULL CHECK (json_valid(target_snapshot_json)
      AND json_extract(target_snapshot_json,'$.channel') IS 'telegram'
      AND json_type(target_snapshot_json,'$.chat_id') IS 'text'
      AND json_type(target_snapshot_json,'$.topic') IS 'object'
      AND (json_extract(target_snapshot_json,'$.topic.kind') IS 'general' OR
        (json_extract(target_snapshot_json,'$.topic.kind') IS 'topic'
         AND json_type(target_snapshot_json,'$.topic.topic_id') IS 'text'))),
    choice_input_id TEXT REFERENCES inbox_events(id),
    managed_send_id TEXT REFERENCES outbox_messages(id),
    updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX outbox_health_pending ON outbox_messages(health_revision,status) WHERE health_revision IS NOT NULL;
CREATE TRIGGER health_initial BEFORE INSERT ON health_settings BEGIN
    SELECT CASE WHEN NEW.revision<>1 OR NEW.choice_input_id IS NOT NULL OR NEW.managed_send_id IS NOT NULL
      OR NOT EXISTS (SELECT 1 FROM conversation_scopes WHERE id=NEW.scope_id AND kind='general')
    THEN RAISE(ABORT,'health bootstrap requires General and initial default') END;
END;
CREATE TRIGGER health_choice_revision BEFORE UPDATE ON health_settings BEGIN
    SELECT CASE WHEN NEW.id IS NOT OLD.id OR NEW.scope_id IS NOT OLD.scope_id
      OR NEW.revision NOT IN (OLD.revision,OLD.revision+1)
    THEN RAISE(ABORT,'health identity fixed; revision advances by one') END;
    SELECT CASE WHEN NEW.revision=OLD.revision AND
      (NEW.desired_enabled IS NOT OLD.desired_enabled OR NEW.target_snapshot_json IS NOT OLD.target_snapshot_json
       OR NEW.choice_input_id IS NOT OLD.choice_input_id)
    THEN RAISE(ABORT,'health choice requires new revision') END;
    SELECT CASE WHEN NEW.revision=OLD.revision+1 AND (NEW.choice_input_id IS OLD.choice_input_id OR NOT EXISTS (
      SELECT 1 FROM inbox_events e WHERE e.id=NEW.choice_input_id AND e.scope_id=NEW.scope_id
        AND e.kind IN ('user_message','user_callback') AND e.principal_json IS NOT NULL))
    THEN RAISE(ABORT,'health choice requires fresh authenticated General input') END;
    SELECT CASE WHEN NEW.managed_send_id IS NOT OLD.managed_send_id AND NEW.managed_send_id IS NOT NULL AND
      (NEW.desired_enabled<>1 OR NOT EXISTS (SELECT 1 FROM outbox_messages m
        WHERE m.id=NEW.managed_send_id AND m.scope_id=NEW.scope_id AND m.operation='send'
          AND m.health_revision=NEW.revision AND m.target_snapshot_json=NEW.target_snapshot_json
          AND m.status='sent' AND m.result_remote_message_id IS NOT NULL))
    THEN RAISE(ABORT,'managed message requires current enabled revision receipt') END;
END;
CREATE TRIGGER health_no_delete BEFORE DELETE ON health_settings BEGIN SELECT RAISE(ABORT,'preserve health user choice'); END;
CREATE TRIGGER outbox_health_scope BEFORE INSERT ON outbox_messages WHEN NEW.health_revision IS NOT NULL BEGIN
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM health_settings h
      WHERE h.scope_id=NEW.scope_id AND h.revision=NEW.health_revision)
    THEN RAISE(ABORT,'health operation requires current General setting revision') END;
    SELECT CASE WHEN NEW.operation IN ('send','pin','edit') AND NOT EXISTS (SELECT 1 FROM health_settings h
      WHERE h.scope_id=NEW.scope_id AND h.desired_enabled=1 AND h.target_snapshot_json=NEW.target_snapshot_json)
    THEN RAISE(ABORT,'health publish requires enabled current target') END;
    SELECT CASE WHEN NEW.operation<>'send' AND NOT EXISTS (SELECT 1 FROM outbox_messages m
      WHERE m.id=NEW.managed_send_id AND m.scope_id=NEW.scope_id AND m.operation='send'
        AND m.health_revision IS NOT NULL AND m.status='sent'
        AND m.result_remote_message_id=NEW.remote_message_id AND m.target_snapshot_json=NEW.target_snapshot_json)
    THEN RAISE(ABORT,'health operation requires this feature remote message and fixed target') END;
END;
CREATE TRIGGER outbox_receipt_immutable BEFORE UPDATE ON outbox_messages
WHEN OLD.status='sent' AND (NEW.status IS NOT OLD.status OR NEW.delivery_result_json IS NOT OLD.delivery_result_json
  OR NEW.result_remote_message_id IS NOT OLD.result_remote_message_id OR NEW.finished_at IS NOT OLD.finished_at)
BEGIN SELECT RAISE(ABORT,'preserve channel receipt'); END;
CREATE TRIGGER tools_general_capabilities BEFORE INSERT ON tool_calls
WHEN EXISTS (SELECT 1 FROM agent_steps s JOIN agent_runs r ON r.id=s.run_id
  JOIN conversation_scopes c ON c.id=r.scope_id WHERE s.id=NEW.step_id AND c.kind='general')
BEGIN
    SELECT CASE WHEN NEW.tool_name NOT IN ('get_account_facts','get_health_status','enqueue_message','record_general_input_processing',
      'get_candles','get_market_snapshot')
    THEN RAISE(ABORT,'General has no trading tool capability') END;
    SELECT CASE WHEN NEW.tool_name IN ('record_general_input_processing','enqueue_message') AND NEW.input_id IS NULL
    THEN RAISE(ABORT,'General completion or message requires active input') END;
END;
CREATE TRIGGER tools_session_capabilities BEFORE INSERT ON tool_calls
WHEN NEW.tool_name IN ('get_health_status','record_general_input_processing') AND NOT EXISTS (
  SELECT 1 FROM agent_steps s JOIN agent_runs r ON r.id=s.run_id JOIN conversation_scopes c ON c.id=r.scope_id
  WHERE s.id=NEW.step_id AND c.kind='general')
BEGIN SELECT RAISE(ABORT,'General tool requires General Run'); END;

CREATE TRIGGER jobs_scope_insert BEFORE INSERT ON jobs BEGIN
    SELECT CASE WHEN EXISTS (SELECT 1 FROM conversation_scopes c WHERE c.id=NEW.scope_id AND c.kind='general')
      AND NEW.kind NOT IN ('session_driver','context_compaction')
    THEN RAISE(ABORT,'General cannot own trading work') END;
    SELECT CASE WHEN NEW.item_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM proposal_items i JOIN conversation_scopes c ON c.session_id=i.session_id
      WHERE i.id=NEW.item_id AND c.id=NEW.scope_id)
    THEN RAISE(ABORT,'job item must belong to scope Session') END;
    SELECT CASE WHEN NEW.attempt_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM order_attempts a JOIN conversation_scopes c ON c.session_id=a.session_id
      WHERE a.id=NEW.attempt_id AND c.id=NEW.scope_id)
    THEN RAISE(ABORT,'job attempt must belong to scope Session') END;
END;
CREATE TRIGGER jobs_scope_immutable BEFORE UPDATE ON jobs
WHEN NEW.scope_id IS NOT OLD.scope_id OR NEW.item_id IS NOT OLD.item_id OR NEW.attempt_id IS NOT OLD.attempt_id
BEGIN SELECT RAISE(ABORT,'immutable job business scope'); END;
CREATE TRIGGER evidence_session_tool BEFORE INSERT ON tool_calls WHEN NEW.tool_name='record_evidence' AND NOT EXISTS (
  SELECT 1 FROM agent_steps s JOIN agent_runs r ON r.id=s.run_id JOIN conversation_scopes c ON c.id=r.scope_id
  WHERE s.id=NEW.step_id AND c.kind='session')
BEGIN SELECT RAISE(ABORT,'evidence tool requires Session Run'); END;

-- Shared Hyperliquid signer scope, never account-specific counters. A scope
-- includes the exchange/network/signing identity. No Backpack nonce contract.
CREATE TABLE signer_nonces (
    signer_scope TEXT PRIMARY KEY,
    exchange TEXT NOT NULL CHECK (exchange='hyperliquid'),
    network TEXT NOT NULL,
    signer_identity TEXT NOT NULL,
    last_nonce INTEGER NOT NULL CHECK (last_nonce >= 0),
    updated_at INTEGER NOT NULL,
    UNIQUE (exchange,network,signer_identity)
) STRICT;

-- Immutable facts. Default foreign-key deletion action is NO ACTION (restrict
-- at statement end); no cascade can erase approval or execution history.
CREATE TRIGGER system_versions_no_update BEFORE UPDATE ON system_versions BEGIN SELECT RAISE(ABORT,'immutable system version'); END;
CREATE TRIGGER system_versions_no_delete BEFORE DELETE ON system_versions BEGIN SELECT RAISE(ABORT,'immutable system version'); END;
-- Assemble members, then seal once in the same transaction before publication.
CREATE TRIGGER proposal_views_no_update BEFORE UPDATE ON proposal_views
WHEN NEW.id IS NOT OLD.id OR NEW.proposal_id IS NOT OLD.proposal_id OR NEW.session_id IS NOT OLD.session_id
  OR NEW.revision IS NOT OLD.revision OR NEW.display_json IS NOT OLD.display_json
  OR NEW.calculation_basis_json IS NOT OLD.calculation_basis_json OR NEW.replacement_map_json IS NOT OLD.replacement_map_json
  OR NEW.schema_version IS NOT OLD.schema_version OR NEW.created_at IS NOT OLD.created_at
  OR OLD.sealed_at IS NOT NULL OR NEW.sealed_at IS NULL
BEGIN SELECT RAISE(ABORT,'immutable proposal view; only initial seal allowed'); END;
CREATE TRIGGER proposal_views_start_unsealed BEFORE INSERT ON proposal_views WHEN NEW.sealed_at IS NOT NULL
BEGIN SELECT RAISE(ABORT,'view requires assembly before seal'); END;
CREATE TRIGGER proposal_views_seal_populated BEFORE UPDATE OF sealed_at ON proposal_views
WHEN NEW.sealed_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM proposal_view_items WHERE view_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'seal requires populated view'); END;
CREATE TRIGGER proposal_views_no_delete BEFORE DELETE ON proposal_views BEGIN SELECT RAISE(ABORT,'immutable proposal view'); END;
CREATE TRIGGER proposal_view_items_no_update BEFORE UPDATE ON proposal_view_items BEGIN SELECT RAISE(ABORT,'immutable view membership'); END;
CREATE TRIGGER proposal_view_items_no_delete BEFORE DELETE ON proposal_view_items BEGIN SELECT RAISE(ABORT,'immutable view membership'); END;
CREATE TRIGGER proposal_decisions_no_update BEFORE UPDATE ON proposal_decisions BEGIN SELECT RAISE(ABORT,'immutable decision'); END;
CREATE TRIGGER proposal_decisions_no_delete BEFORE DELETE ON proposal_decisions BEGIN SELECT RAISE(ABORT,'immutable decision'); END;
CREATE TRIGGER checkpoints_no_update BEFORE UPDATE ON checkpoints BEGIN SELECT RAISE(ABORT,'append-only checkpoint'); END;
CREATE TRIGGER checkpoints_no_delete BEFORE DELETE ON checkpoints BEGIN SELECT RAISE(ABORT,'append-only checkpoint'); END;
CREATE TRIGGER context_records_no_update BEFORE UPDATE ON context_records BEGIN SELECT RAISE(ABORT,'append-only context; append correction'); END;
CREATE TRIGGER context_records_no_delete BEFORE DELETE ON context_records BEGIN SELECT RAISE(ABORT,'append-only context'); END;
CREATE TRIGGER proposal_items_no_delete BEFORE DELETE ON proposal_items BEGIN SELECT RAISE(ABORT,'preserve proposal intent'); END;
CREATE TRIGGER proposal_items_intent_immutable BEFORE UPDATE ON proposal_items
WHEN NEW.id IS NOT OLD.id OR NEW.proposal_id IS NOT OLD.proposal_id OR NEW.session_id IS NOT OLD.session_id
  OR NEW.system_id IS NOT OLD.system_id OR NEW.episode_id IS NOT OLD.episode_id
  OR NEW.pinned_version_id IS NOT OLD.pinned_version_id OR NEW.account_id IS NOT OLD.account_id
  OR NEW.kind IS NOT OLD.kind OR NEW.intent_json IS NOT OLD.intent_json
  OR NEW.schema_version IS NOT OLD.schema_version OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT,'immutable proposal intent'); END;

CREATE TRIGGER decisions_validate_input BEFORE INSERT ON proposal_decisions BEGIN
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM proposal_views WHERE id=NEW.view_id AND sealed_at IS NOT NULL)
    THEN RAISE(ABORT,'decision requires sealed view') END;
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM inbox_events e WHERE e.id=NEW.input_id
        AND EXISTS (SELECT 1 FROM conversation_scopes c WHERE c.id=e.scope_id AND c.session_id=NEW.session_id) AND e.kind IN ('user_message','user_callback') AND e.principal_json IS NOT NULL)
    THEN RAISE(ABORT,'decision requires authenticated user input') END;
END;
CREATE TRIGGER decision_items_no_update BEFORE UPDATE ON proposal_decision_items BEGIN SELECT RAISE(ABORT,'immutable decision membership'); END;
CREATE TRIGGER decision_items_no_delete BEFORE DELETE ON proposal_decision_items BEGIN SELECT RAISE(ABORT,'immutable decision membership'); END;
CREATE TRIGGER decision_items_bound_selection BEFORE INSERT ON proposal_decision_items BEGIN
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM proposal_decisions d WHERE d.id=NEW.decision_id
       AND NEW.ordinal<d.selection_count AND ((NEW.ordinal=0)=(NEW.item_id=d.first_selected_item_id)))
    THEN RAISE(ABORT,'decision selection ordinal out of bounds') END;
END;
CREATE TRIGGER items_validate_approval_insert BEFORE INSERT ON proposal_items WHEN NEW.approval_decision_id IS NOT NULL BEGIN
    SELECT RAISE(ABORT,'create immutable intent before recording approval');
END;
CREATE TRIGGER items_validate_approval_update BEFORE UPDATE OF approval_decision_id,approved_view_id ON proposal_items WHEN NEW.approval_decision_id IS NOT NULL BEGIN
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM proposal_decisions d
        WHERE d.id=NEW.approval_decision_id AND d.action='approve' AND d.outcome='accepted'
          AND d.selection_count=(SELECT count(*) FROM proposal_decision_items m WHERE m.decision_id=d.id))
    THEN RAISE(ABORT,'approval requires complete accepted approve selection') END;
END;
CREATE TRIGGER steps_background_owner_insert BEFORE INSERT ON agent_steps WHEN NEW.background_job_id IS NOT NULL BEGIN
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM jobs WHERE id=NEW.background_job_id AND kind IN ('context_compaction','recap'))
    THEN RAISE(ABORT,'only context jobs own background agent steps') END;
END;
CREATE TRIGGER steps_owner_immutable BEFORE UPDATE OF id,run_id,background_job_id,step_index ON agent_steps
WHEN NEW.id IS NOT OLD.id OR NEW.run_id IS NOT OLD.run_id OR NEW.background_job_id IS NOT OLD.background_job_id OR NEW.step_index IS NOT OLD.step_index
BEGIN SELECT RAISE(ABORT,'immutable step owner'); END;
CREATE TRIGGER jobs_kind_immutable BEFORE UPDATE OF kind ON jobs WHEN NEW.kind IS NOT OLD.kind BEGIN SELECT RAISE(ABORT,'immutable job kind'); END;
-- Fixed product authorization uses the existing Job payload, not a new Job kind.
CREATE TRIGGER jobs_background_product BEFORE INSERT ON jobs WHEN NEW.kind IN ('recap','context_compaction') BEGIN
    SELECT CASE WHEN NOT coalesce(
      (NEW.kind='recap' AND json_extract(NEW.payload_json,'$.product_kind')='recap') OR
      (NEW.kind='context_compaction' AND json_extract(NEW.payload_json,'$.product_kind') IN ('summary','memory','message_summary')),0)
    THEN RAISE(ABORT,'background Job product must match its fixed purpose') END;
END;
CREATE TRIGGER jobs_background_payload_immutable BEFORE UPDATE OF payload_json ON jobs
WHEN OLD.kind IN ('recap','context_compaction') AND NEW.payload_json IS NOT OLD.payload_json
BEGIN SELECT RAISE(ABORT,'immutable background authorization'); END;
CREATE TRIGGER tools_owner_capability BEFORE INSERT ON tool_calls BEGIN
    SELECT CASE WHEN EXISTS (SELECT 1 FROM agent_steps WHERE id=NEW.step_id AND background_job_id IS NOT NULL)
      AND (NEW.tool_name<>'submit_background_result' OR NEW.input_id IS NOT NULL OR NEW.model_call_id IS NOT NULL)
    THEN RAISE(ABORT,'background owner only permits submit_background_result without conversation input') END;
    SELECT CASE WHEN NEW.tool_name='submit_background_result' AND NOT EXISTS (
      SELECT 1 FROM agent_steps s JOIN jobs j ON j.id=s.background_job_id WHERE s.id=NEW.step_id
        AND ((j.kind='recap' AND json_extract(NEW.args_json,'$.kind')='recap') OR
          (j.kind='context_compaction' AND json_extract(NEW.args_json,'$.kind') IN ('summary','memory','message_summary')))
        AND json_extract(NEW.args_json,'$.kind')=json_extract(j.payload_json,'$.product_kind'))
    THEN RAISE(ABORT,'background result requires authorized background owner and product') END;
END;
CREATE TRIGGER tools_validate_alias BEFORE INSERT ON tool_calls WHEN NEW.canonical_call_id IS NOT NULL BEGIN
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM tool_calls c WHERE c.id=NEW.canonical_call_id
        AND c.canonical_call_id IS NULL AND c.idempotency_key IS NOT NULL
        AND c.tool_name=NEW.tool_name AND c.args_digest=NEW.args_digest AND c.args_json=NEW.args_json)
    THEN RAISE(ABORT,'alias requires canonical business call with matching tool and arguments') END;
END;
CREATE TRIGGER tools_identity_immutable BEFORE UPDATE ON tool_calls
WHEN NEW.id IS NOT OLD.id OR NEW.step_id IS NOT OLD.step_id OR NEW.host_call_id IS NOT OLD.host_call_id
  OR NEW.input_id IS NOT OLD.input_id OR NEW.model_call_id IS NOT OLD.model_call_id
  OR NEW.tool_name IS NOT OLD.tool_name OR NEW.args_digest IS NOT OLD.args_digest OR NEW.args_json IS NOT OLD.args_json
  OR NEW.idempotency_key IS NOT OLD.idempotency_key OR NEW.canonical_call_id IS NOT OLD.canonical_call_id
BEGIN SELECT RAISE(ABORT,'immutable technical/business call identity'); END;
CREATE TRIGGER inbox_identity_immutable BEFORE UPDATE ON inbox_events
WHEN NEW.id IS NOT OLD.id OR NEW.scope_id IS NOT OLD.scope_id OR NEW.source IS NOT OLD.source
  OR NEW.source_event_id IS NOT OLD.source_event_id OR NEW.seq IS NOT OLD.seq OR NEW.payload_json IS NOT OLD.payload_json
  OR NEW.kind IS NOT OLD.kind OR NEW.principal_json IS NOT OLD.principal_json OR NEW.received_at IS NOT OLD.received_at
  OR (OLD.run_id IS NOT NULL AND (NEW.run_id IS NOT OLD.run_id OR NEW.incorporated_at IS NOT OLD.incorporated_at
    OR NEW.incorporated_checkpoint_id IS NOT OLD.incorporated_checkpoint_id))
BEGIN SELECT RAISE(ABORT,'immutable input or incorporated run'); END;
CREATE TRIGGER inbox_validate_resolution BEFORE UPDATE ON inbox_events WHEN NEW.semantic_status='resolved' BEGIN
    SELECT CASE WHEN OLD.semantic_status NOT IN ('needs_clarification','resolved') OR NOT EXISTS (
        SELECT 1 FROM inbox_events e WHERE e.id=NEW.resolved_by_event_id AND e.scope_id=NEW.scope_id
        AND e.seq>NEW.seq AND e.kind IN ('user_message','user_callback') AND e.principal_json IS NOT NULL)
    THEN RAISE(ABORT,'clarification closure requires later real user input in same session') END;
    SELECT CASE WHEN OLD.semantic_status='resolved' AND
      (NEW.resolved_by_event_id IS NOT OLD.resolved_by_event_id OR NEW.resolution_json IS NOT OLD.resolution_json OR NEW.resolved_at IS NOT OLD.resolved_at)
    THEN RAISE(ABORT,'immutable clarification resolution') END;
END;
CREATE TRIGGER inbox_no_resolved_insert BEFORE INSERT ON inbox_events WHEN NEW.semantic_status='resolved' BEGIN SELECT RAISE(ABORT,'resolve an existing clarification'); END;
CREATE TRIGGER inbox_resolution_terminal BEFORE UPDATE ON inbox_events WHEN OLD.semantic_status='resolved' AND NEW.semantic_status<>'resolved' BEGIN SELECT RAISE(ABORT,'resolved input is terminal'); END;
CREATE TRIGGER accounts_identity_immutable BEFORE UPDATE OF id,exchange,network,external_account_id ON accounts
WHEN NEW.id IS NOT OLD.id OR NEW.exchange IS NOT OLD.exchange OR NEW.network IS NOT OLD.network OR NEW.external_account_id IS NOT OLD.external_account_id
BEGIN SELECT RAISE(ABORT,'credential rotation cannot change account identity'); END;
CREATE TRIGGER outbox_content_immutable BEFORE UPDATE ON outbox_messages
WHEN NEW.id IS NOT OLD.id OR NEW.scope_id IS NOT OLD.scope_id OR NEW.view_id IS NOT OLD.view_id
  OR NEW.operation IS NOT OLD.operation OR NEW.health_revision IS NOT OLD.health_revision
  OR NEW.managed_send_id IS NOT OLD.managed_send_id OR NEW.remote_message_id IS NOT OLD.remote_message_id
  OR NEW.dedupe_key IS NOT OLD.dedupe_key OR NEW.target_snapshot_json IS NOT OLD.target_snapshot_json OR NEW.content_json IS NOT OLD.content_json
BEGIN SELECT RAISE(ABORT,'immutable delivery content and target'); END;
CREATE TRIGGER nonces_monotonic BEFORE UPDATE ON signer_nonces
WHEN NEW.signer_scope IS NOT OLD.signer_scope OR NEW.exchange IS NOT OLD.exchange OR NEW.network IS NOT OLD.network
  OR NEW.signer_identity IS NOT OLD.signer_identity OR NEW.last_nonce<=OLD.last_nonce OR NEW.updated_at<OLD.updated_at
BEGIN SELECT RAISE(ABORT,'signer nonce must increase in the same scope'); END;

-- Business-kind approval guards are checked again with current applicability,
-- account binding and claim generation inside the committing application txn.
CREATE TRIGGER versions_require_system_approval BEFORE INSERT ON system_versions BEGIN
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM proposal_items i WHERE i.id=NEW.approval_item_id
      AND i.kind='system_version' AND i.system_id=NEW.system_id AND i.approval_decision_id IS NOT NULL)
    THEN RAISE(ABORT,'version requires system-version approval') END;
END;
CREATE TRIGGER bindings_require_binding_approval BEFORE INSERT ON account_bindings BEGIN
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM proposal_items i WHERE i.id=NEW.approval_item_id
      AND i.kind='account_bind' AND i.account_id=NEW.account_id AND i.session_id=NEW.session_id AND i.approval_decision_id IS NOT NULL)
    THEN RAISE(ABORT,'binding requires account-bind approval') END;
END;
CREATE TRIGGER attempts_require_order_approval BEFORE INSERT ON order_attempts BEGIN
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM proposal_items i WHERE i.id=NEW.item_id
      AND i.kind='order' AND i.approval_decision_id IS NOT NULL AND i.status IN ('approved','executing'))
    THEN RAISE(ABORT,'attempt requires applicable order approval') END;
END;
CREATE TRIGGER watches_require_timer_approval BEFORE INSERT ON watches WHEN NEW.kind='discussion_timer' BEGIN
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM proposal_items i WHERE i.id=NEW.approval_item_id
      AND i.kind='discussion_timer' AND i.session_id=NEW.session_id AND i.proposal_id=NEW.proposal_id AND i.approval_decision_id IS NOT NULL)
    THEN RAISE(ABORT,'timer requires separate timer approval') END;
END;

-- The seal lives on the view, independent of delivery lifecycle.
CREATE TRIGGER view_items_no_late_append BEFORE INSERT ON proposal_view_items
WHEN EXISTS (SELECT 1 FROM proposal_views WHERE id=NEW.view_id AND sealed_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'published view membership is sealed'); END;
CREATE TRIGGER tools_success_immutable BEFORE UPDATE ON tool_calls
WHEN OLD.status='succeeded' AND (NEW.status IS NOT OLD.status OR NEW.result_json IS NOT OLD.result_json
  OR NEW.error_json IS NOT OLD.error_json OR NEW.finished_at IS NOT OLD.finished_at)
BEGIN SELECT RAISE(ABORT,'successful tool result is immutable'); END;
CREATE TRIGGER tools_generation_monotonic BEFORE UPDATE OF claim_generation ON tool_calls
WHEN NEW.claim_generation<OLD.claim_generation
BEGIN SELECT RAISE(ABORT,'tool generation cannot decrease'); END;
CREATE TRIGGER runs_generation_monotonic BEFORE UPDATE OF claim_generation ON agent_runs
WHEN NEW.claim_generation<OLD.claim_generation OR NEW.claim_generation>OLD.claim_generation+1
BEGIN SELECT RAISE(ABORT,'run claim increments by one'); END;
CREATE TRIGGER jobs_generation_monotonic BEFORE UPDATE OF claim_generation ON jobs
WHEN NEW.claim_generation<OLD.claim_generation OR NEW.claim_generation>OLD.claim_generation+1
BEGIN SELECT RAISE(ABORT,'job claim increments by one'); END;
CREATE TRIGGER runs_identity_terminal BEFORE UPDATE ON agent_runs
WHEN NEW.id IS NOT OLD.id OR NEW.scope_id IS NOT OLD.scope_id
  OR (OLD.status IN ('succeeded','failed','cancelled') AND NEW.status IS NOT OLD.status)
BEGIN SELECT RAISE(ABORT,'run identity and terminal state are fixed'); END;
CREATE TRIGGER inbox_clarification_guard BEFORE UPDATE ON inbox_events
WHEN (OLD.semantic_status='needs_clarification' AND NEW.semantic_status NOT IN ('needs_clarification','resolved'))
  OR (OLD.semantic_status IN ('needs_clarification','resolved') AND
    (NEW.clarification_json IS NOT OLD.clarification_json OR NEW.clarification_message_id IS NOT OLD.clarification_message_id))
BEGIN SELECT RAISE(ABORT,'explicit resolution required; preserve original question'); END;
CREATE TRIGGER bindings_identity_immutable BEFORE UPDATE ON account_bindings
WHEN NEW.id IS NOT OLD.id OR NEW.account_id IS NOT OLD.account_id OR NEW.session_id IS NOT OLD.session_id
  OR NEW.approval_item_id IS NOT OLD.approval_item_id OR NEW.binding_generation IS NOT OLD.binding_generation
  OR NEW.opened_at IS NOT OLD.opened_at OR (OLD.status='closed' AND NEW.status<>'closed')
  OR (OLD.status='closing' AND NEW.status='active')
BEGIN SELECT RAISE(ABORT,'immutable binding identity; no reopening'); END;
CREATE TRIGGER bindings_validate_release BEFORE UPDATE ON account_bindings WHEN NEW.status IN ('closing','closed') BEGIN
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM proposal_items i WHERE i.id=NEW.unbind_item_id
      AND i.kind='account_unbind' AND i.account_id=NEW.account_id AND i.session_id=NEW.session_id AND i.approval_decision_id IS NOT NULL)
    THEN RAISE(ABORT,'closing requires separate unbind approval') END;
    SELECT CASE WHEN NEW.status='closed' AND (NOT EXISTS (
      SELECT 1 FROM context_records c WHERE c.id=NEW.sender_stopped_record_id AND c.kind='sender_stopped'
        AND c.account_id=NEW.account_id AND c.session_id=NEW.session_id) OR NOT EXISTS (
      SELECT 1 FROM context_records c WHERE c.id=NEW.release_record_id AND c.kind='binding_release'
        AND c.account_id=NEW.account_id AND c.session_id=NEW.session_id))
    THEN RAISE(ABORT,'release requires matching sender-stop and unbinding evidence') END;
END;
CREATE TRIGGER bindings_start_active BEFORE INSERT ON account_bindings WHEN NEW.status<>'active'
BEGIN SELECT RAISE(ABORT,'binding starts active'); END;
-- Preserved closed bindings are the account's durable generation high-water mark.
-- Allocate the next generation inside the same BEGIN IMMEDIATE transaction.
CREATE TRIGGER bindings_generation_next BEFORE INSERT ON account_bindings
WHEN NEW.binding_generation<>(SELECT COALESCE(MAX(binding_generation),0)+1
    FROM account_bindings WHERE account_id=NEW.account_id)
BEGIN SELECT RAISE(ABORT,'binding generation must advance by one per account'); END;
CREATE TRIGGER attempts_identity_immutable BEFORE UPDATE ON order_attempts
WHEN NEW.id IS NOT OLD.id OR NEW.item_id IS NOT OLD.item_id OR NEW.account_id IS NOT OLD.account_id
  OR NEW.session_id IS NOT OLD.session_id OR NEW.binding_id IS NOT OLD.binding_id
  OR NEW.client_order_id IS NOT OLD.client_order_id OR NEW.operation_key IS NOT OLD.operation_key
  OR NEW.request_json IS NOT OLD.request_json OR NEW.calculation_record_id IS NOT OLD.calculation_record_id
BEGIN SELECT RAISE(ABORT,'immutable submission identity and request'); END;
CREATE TRIGGER orders_identity_immutable BEFORE UPDATE ON orders
WHEN NEW.id IS NOT OLD.id OR NEW.account_id IS NOT OLD.account_id
  OR NEW.exchange_namespace IS NOT OLD.exchange_namespace OR NEW.exchange_order_id IS NOT OLD.exchange_order_id
  OR (OLD.attempt_id IS NOT NULL AND (NEW.attempt_id IS NOT OLD.attempt_id OR NEW.origin_session_id IS NOT OLD.origin_session_id))
BEGIN SELECT RAISE(ABORT,'immutable exchange identity and original submission attribution'); END;
CREATE TRIGGER fills_identity_immutable BEFORE UPDATE ON fills
WHEN NEW.id IS NOT OLD.id OR NEW.account_id IS NOT OLD.account_id
  OR NEW.exchange_namespace IS NOT OLD.exchange_namespace OR NEW.exchange_fill_id IS NOT OLD.exchange_fill_id
BEGIN SELECT RAISE(ABORT,'immutable exchange fill identity'); END;
CREATE TRIGGER watches_scope_immutable BEFORE UPDATE ON watches
WHEN NEW.id IS NOT OLD.id OR NEW.session_id IS NOT OLD.session_id OR NEW.system_id IS NOT OLD.system_id
  OR NEW.kind IS NOT OLD.kind OR NEW.approval_item_id IS NOT OLD.approval_item_id OR NEW.proposal_id IS NOT OLD.proposal_id
  OR NEW.intent_json IS NOT OLD.intent_json OR NEW.scope_json IS NOT OLD.scope_json
  OR NEW.pinned_version_id IS NOT OLD.pinned_version_id OR NEW.episode_id IS NOT OLD.episode_id OR NEW.timezone IS NOT OLD.timezone
BEGIN SELECT RAISE(ABORT,'replace watch to change its intent or approved scope'); END;
CREATE TRIGGER outbox_view_session BEFORE INSERT ON outbox_messages WHEN NEW.view_id IS NOT NULL BEGIN
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM proposal_views v WHERE v.id=NEW.view_id AND v.session_id=(SELECT session_id FROM conversation_scopes WHERE id=NEW.scope_id) AND v.sealed_at IS NOT NULL)
      OR NOT EXISTS (SELECT 1 FROM proposal_view_items v WHERE v.view_id=NEW.view_id)
    THEN RAISE(ABORT,'delivery requires a populated view in the same session') END;
END;
CREATE INDEX attempts_unresolved ON order_attempts(created_at) WHERE status IN ('running','response_lost');
CREATE INDEX orders_episode ON orders(episode_id) WHERE episode_id IS NOT NULL;
CREATE INDEX fills_episode ON fills(episode_id) WHERE episode_id IS NOT NULL;
CREATE INDEX fills_order ON fills(order_id) WHERE order_id IS NOT NULL;
-- Canonical revision CAS: in BEGIN IMMEDIATE verify target revision=:expected
-- AND NOT EXISTS (SELECT 1 FROM context_records WHERE supersedes_id=:target).
-- Append one successor; never UPDATE the old fact. Independent counterevidence
-- uses parent_id / a contradicts link, not supersedes_id.
CREATE UNIQUE INDEX context_one_successor ON context_records(supersedes_id) WHERE supersedes_id IS NOT NULL;
CREATE TRIGGER context_revision_successor BEFORE INSERT ON context_records WHEN NEW.supersedes_id IS NOT NULL BEGIN
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM context_records c
      WHERE c.id=NEW.supersedes_id AND NEW.revision=c.revision+1)
    THEN RAISE(ABORT,'canonical successor requires predecessor revision +1') END;
END;
CREATE INDEX context_scope ON context_records(session_id,kind,created_at);
CREATE INDEX context_dependencies ON context_links(source_record_id,relation);
CREATE INDEX context_derived_from ON context_links(target_record_id) WHERE target_record_id IS NOT NULL;

-- One old item points to the replacement view; split/merge sets remain in its
-- replacement_map_json. Host validates old/new members and semantic scope.
CREATE TRIGGER items_replacement_immutable BEFORE UPDATE ON proposal_items
WHEN OLD.superseded_by_view_id IS NOT NULL AND NEW.superseded_by_view_id IS NOT OLD.superseded_by_view_id
BEGIN SELECT RAISE(ABORT,'preserve first replacement view'); END;
CREATE TRIGGER items_replacement_requires_settled_attempts BEFORE UPDATE ON proposal_items
WHEN NEW.status='superseded' AND EXISTS (SELECT 1 FROM order_attempts a
  WHERE a.item_id=OLD.id AND a.status IN ('running','response_lost'))
BEGIN SELECT RAISE(ABORT,'replacement requires reconciliation of unknown submission'); END;
CREATE TRIGGER items_approval_history_immutable BEFORE UPDATE ON proposal_items
WHEN OLD.approval_decision_id IS NOT NULL AND
  (NEW.approval_decision_id IS NOT OLD.approval_decision_id OR NEW.approved_view_id IS NOT OLD.approved_view_id)
BEGIN SELECT RAISE(ABORT,'preserve original approval; later decisions remain independent facts'); END;
CREATE TRIGGER inbox_no_delete BEFORE DELETE ON inbox_events BEGIN SELECT RAISE(ABORT,'preserve original input'); END;
CREATE TRIGGER nonces_no_delete BEFORE DELETE ON signer_nonces BEGIN SELECT RAISE(ABORT,'preserve signer allocation progress'); END;
CREATE TRIGGER inbox_incorporation_live BEFORE UPDATE OF run_id ON inbox_events WHEN OLD.run_id IS NULL AND NEW.run_id IS NOT NULL BEGIN
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.id=NEW.run_id AND r.scope_id=NEW.scope_id AND r.status='running')
    THEN RAISE(ABORT,'input incorporation requires running owner') END;
END;
CREATE TRIGGER inbox_receive_unassigned BEFORE INSERT ON inbox_events WHEN NEW.run_id IS NOT NULL
BEGIN SELECT RAISE(ABORT,'receive input before incorporation at model boundary'); END;
CREATE TRIGGER bindings_closed_evidence_immutable BEFORE UPDATE ON account_bindings
WHEN OLD.status='closed' AND (NEW.closed_at IS NOT OLD.closed_at OR NEW.closing_at IS NOT OLD.closing_at
  OR NEW.unbind_item_id IS NOT OLD.unbind_item_id OR NEW.sender_stopped_record_id IS NOT OLD.sender_stopped_record_id
  OR NEW.release_record_id IS NOT OLD.release_record_id)
BEGIN SELECT RAISE(ABORT,'preserve completed unbinding evidence'); END;
CREATE INDEX outbox_unknown ON outbox_messages(next_attempt_at) WHERE status='response_lost';

-- Keep aggregate identities too: REPLACE must not reset an account's grants,
-- a session's lifecycle, or an episode's attribution under an existing ID.
-- With mandatory recursive_triggers=ON these guards cover implicit deletes.
CREATE TRIGGER trading_systems_no_delete BEFORE DELETE ON trading_systems BEGIN SELECT RAISE(ABORT,'preserve system history'); END;
CREATE TRIGGER trading_sessions_no_delete BEFORE DELETE ON trading_sessions BEGIN SELECT RAISE(ABORT,'preserve session history'); END;
CREATE TRIGGER trading_episodes_no_delete BEFORE DELETE ON trading_episodes BEGIN SELECT RAISE(ABORT,'preserve episode history'); END;
CREATE TRIGGER accounts_no_delete BEFORE DELETE ON accounts BEGIN SELECT RAISE(ABORT,'preserve account identity and authorization'); END;
CREATE TRIGGER proposals_no_delete BEFORE DELETE ON proposals BEGIN SELECT RAISE(ABORT,'preserve proposal history'); END;
CREATE TRIGGER tool_calls_no_delete BEFORE DELETE ON tool_calls BEGIN SELECT RAISE(ABORT,'preserve tool_calls history'); END;
CREATE TRIGGER order_attempts_no_delete BEFORE DELETE ON order_attempts BEGIN SELECT RAISE(ABORT,'preserve order_attempts history'); END;
CREATE TRIGGER model_calls_no_delete BEFORE DELETE ON model_calls BEGIN SELECT RAISE(ABORT,'preserve model_calls history'); END;
CREATE TRIGGER run_events_no_delete BEFORE DELETE ON run_events BEGIN SELECT RAISE(ABORT,'preserve run_events history'); END;
CREATE TRIGGER account_bindings_no_delete BEFORE DELETE ON account_bindings BEGIN SELECT RAISE(ABORT,'preserve account_bindings history'); END;
CREATE TRIGGER outbox_messages_no_delete BEFORE DELETE ON outbox_messages BEGIN SELECT RAISE(ABORT,'preserve outbox_messages history'); END;
CREATE TRIGGER orders_no_delete BEFORE DELETE ON orders BEGIN SELECT RAISE(ABORT,'preserve orders history'); END;
CREATE TRIGGER fills_no_delete BEFORE DELETE ON fills BEGIN SELECT RAISE(ABORT,'preserve fills history'); END;
CREATE TRIGGER watches_no_delete BEFORE DELETE ON watches BEGIN SELECT RAISE(ABORT,'preserve watches history'); END;
CREATE TRIGGER market_watch_state_no_delete BEFORE DELETE ON market_watch_state BEGIN SELECT RAISE(ABORT,'preserve Watch sampling state'); END;
CREATE TRIGGER jobs_no_delete BEFORE DELETE ON jobs BEGIN SELECT RAISE(ABORT,'preserve jobs history'); END;
CREATE TRIGGER agent_runs_no_delete BEFORE DELETE ON agent_runs BEGIN SELECT RAISE(ABORT,'preserve agent_runs history'); END;
CREATE TRIGGER agent_steps_no_delete BEFORE DELETE ON agent_steps BEGIN SELECT RAISE(ABORT,'preserve agent_steps history'); END;
CREATE TRIGGER context_links_no_delete BEFORE DELETE ON context_links BEGIN SELECT RAISE(ABORT,'preserve context_links history'); END;
CREATE TRIGGER run_events_no_update BEFORE UPDATE ON run_events BEGIN SELECT RAISE(ABORT,'append-only run event'); END;
CREATE TRIGGER context_links_no_update BEFORE UPDATE ON context_links BEGIN SELECT RAISE(ABORT,'append-only context link'); END;
-- Validate the snapshot after Inbox incorporation and before sending the model request.
-- Checkpoints remain generic for other continuation states; only request snapshots
-- use this versioned shape. No mutable Session/Run current-input mirror is needed.
CREATE TRIGGER models_bind_input_checkpoint BEFORE INSERT ON model_calls BEGIN
    SELECT CASE WHEN EXISTS (SELECT 1 FROM agent_steps WHERE id=NEW.step_id AND background_job_id IS NOT NULL)
      AND NEW.input_checkpoint_id IS NOT NULL
    THEN RAISE(ABORT,'background model has no conversation input checkpoint') END;
    SELECT CASE WHEN EXISTS (SELECT 1 FROM agent_steps WHERE id=NEW.step_id AND run_id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM checkpoints c JOIN agent_steps s ON s.run_id=c.run_id
        WHERE c.id=NEW.input_checkpoint_id AND s.id=NEW.step_id
          AND json_extract(c.state_json,'$.version')=1
          AND json_extract(c.state_json,'$.kind')='run_input'
          AND json_type(c.state_json,'$.visible_input_refs')='array'
          AND json_type(c.state_json,'$.active_input_ref') IN ('text','null'))
    THEN RAISE(ABORT,'Run model requires a versioned input checkpoint in the same Run') END;
    SELECT CASE WHEN EXISTS (
      SELECT 1 FROM checkpoints c, json_each(c.state_json,'$.visible_input_refs') v
      WHERE c.id=NEW.input_checkpoint_id AND (v.type<>'text' OR NOT EXISTS (
        SELECT 1 FROM inbox_events e WHERE e.id=v.value AND e.run_id=c.run_id AND e.incorporated_checkpoint_id IS NOT NULL)))
      OR EXISTS (SELECT 1 FROM checkpoints c, json_each(c.state_json,'$.visible_input_refs') a,
        json_each(c.state_json,'$.visible_input_refs') b
        JOIN inbox_events ea ON ea.id=a.value JOIN inbox_events eb ON eb.id=b.value
        WHERE c.id=NEW.input_checkpoint_id AND a.key<b.key AND ea.seq>=eb.seq)
    THEN RAISE(ABORT,'visible inputs must be incorporated, unique and seq ordered') END;
    SELECT CASE WHEN EXISTS (SELECT 1 FROM checkpoints c JOIN inbox_events e ON e.run_id=c.run_id
      WHERE c.id=NEW.input_checkpoint_id AND e.semantic_status='pending' AND NOT EXISTS (
        SELECT 1 FROM json_each(c.state_json,'$.visible_input_refs') v WHERE v.value=e.id))
    THEN RAISE(ABORT,'model snapshot must include pending incorporated inputs') END;
    SELECT CASE WHEN EXISTS (SELECT 1 FROM checkpoints c WHERE c.id=NEW.input_checkpoint_id
      AND json_type(c.state_json,'$.active_input_ref')='text' AND NOT EXISTS (
        SELECT 1 FROM inbox_events e JOIN json_each(c.state_json,'$.visible_input_refs') v ON v.value=e.id
        WHERE e.id=json_extract(c.state_json,'$.active_input_ref') AND e.run_id=c.run_id AND e.semantic_status='pending'
          AND (e.kind NOT IN ('user_message','user_callback') OR NOT EXISTS (
            SELECT 1 FROM inbox_events prior WHERE prior.run_id=e.run_id AND prior.seq<e.seq
              -- Begin Session steering
              AND NOT EXISTS (
                SELECT 1 FROM inbox_events target JOIN conversation_scopes scope ON scope.id=e.scope_id
                JOIN checkpoints steering ON steering.id=e.incorporated_checkpoint_id AND steering.run_id=e.run_id
                JOIN model_calls m ON m.step_id=steering.step_id AND m.id=target.processing_json->>'$.model_call_ref'
                JOIN checkpoints original ON original.id=m.input_checkpoint_id AND original.run_id=e.run_id
                WHERE scope.kind='session' AND e.kind='user_message' AND target.run_id=e.run_id
                  AND target.id=e.payload_json->>'$.steer_event_ref' AND target.semantic_status='processed'
                  AND target.processing_json->>'$.kind'='steered' AND target.processing_json->>'$.next_reply_ref'=e.id
                  AND original.state_json->>'$.active_input_ref'=target.id
                  AND steering.state_json->>'$.kind'='steered' AND steering.state_json->>'$.model_call_ref'=m.id
                  AND steering.state_json->>'$.event_ref'=target.id AND steering.state_json->>'$.next_reply_ref'=e.id)
              -- End Session steering
              AND prior.kind IN ('user_message','user_callback') AND prior.semantic_status='pending'))))
    THEN RAISE(ABORT,'active input must be pending and respect user input order') END;
    SELECT CASE WHEN EXISTS (SELECT 1 FROM agent_steps s JOIN agent_steps prior ON prior.run_id=s.run_id
      JOIN model_calls m ON m.step_id=prior.id JOIN checkpoints c ON c.id=m.input_checkpoint_id
      JOIN checkpoints next ON next.id=NEW.input_checkpoint_id
      JOIN inbox_events e ON e.id=json_extract(c.state_json,'$.active_input_ref')
      WHERE s.id=NEW.step_id AND e.semantic_status='pending'
        AND json_extract(c.state_json,'$.active_input_ref') IS NOT json_extract(next.state_json,'$.active_input_ref')
        AND c.sequence=(SELECT max(pc.sequence) FROM model_calls pm JOIN agent_steps ps ON ps.id=pm.step_id
          JOIN checkpoints pc ON pc.id=pm.input_checkpoint_id WHERE ps.run_id=s.run_id))
    THEN RAISE(ABORT,'complete or persist clarification before advancing active input') END;
    SELECT CASE WHEN EXISTS (SELECT 1 FROM agent_steps s JOIN agent_steps prior ON prior.run_id=s.run_id
      JOIN model_calls m ON m.step_id=prior.id JOIN checkpoints c ON c.id=m.input_checkpoint_id
      JOIN checkpoints next ON next.id=NEW.input_checkpoint_id
      WHERE s.id=NEW.step_id AND (m.status IN ('running','response_lost') OR c.sequence>=next.sequence))
      OR EXISTS (SELECT 1 FROM agent_steps s JOIN agent_steps ts ON ts.run_id=s.run_id
        JOIN tool_calls t ON t.step_id=ts.id WHERE s.id=NEW.step_id AND t.status IN ('running','response_lost'))
    THEN RAISE(ABORT,'finish or recover prior model tool batch before next model boundary') END;
END;
CREATE TRIGGER model_calls_identity_immutable BEFORE UPDATE ON model_calls
WHEN NEW.id IS NOT OLD.id OR NEW.step_id IS NOT OLD.step_id OR NEW.provider IS NOT OLD.provider
  OR NEW.model IS NOT OLD.model OR NEW.request_json IS NOT OLD.request_json
  OR NEW.input_checkpoint_id IS NOT OLD.input_checkpoint_id
  OR NEW.schema_version IS NOT OLD.schema_version OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT,'immutable model request and identity'); END;
CREATE TRIGGER model_calls_success_immutable BEFORE UPDATE ON model_calls WHEN OLD.status='succeeded'
BEGIN SELECT RAISE(ABORT,'immutable successful model response and usage'); END;

-- Every business UPDATE uses WHERE id=:id AND revision=:expected and
-- SET revision=revision+1; require exactly one changed row before committing.
-- Triggers enforce +1, not authorization or the presence of the CAS predicate.
-- Watch revision fences every lifecycle change to its immutable intent;
-- trigger_generation counts trigger emissions, independently of revision.
CREATE TRIGGER orders_revision_step BEFORE UPDATE ON orders
WHEN NEW.revision<>OLD.revision+1
BEGIN SELECT RAISE(ABORT,'orders update requires revision +1'); END;
CREATE TRIGGER fills_revision_step BEFORE UPDATE ON fills
WHEN NEW.revision<>OLD.revision+1
BEGIN SELECT RAISE(ABORT,'fills update requires revision +1'); END;
CREATE TRIGGER order_attempts_revision_step BEFORE UPDATE ON order_attempts
WHEN NEW.revision<>OLD.revision+1
BEGIN SELECT RAISE(ABORT,'order_attempts update requires revision +1'); END;
CREATE TRIGGER watches_revision_step BEFORE UPDATE ON watches
WHEN NEW.revision<>OLD.revision+1
BEGIN SELECT RAISE(ABORT,'watches update requires revision +1'); END;
CREATE TRIGGER watches_generation_monotonic BEFORE UPDATE ON watches
WHEN NEW.trigger_generation<OLD.trigger_generation OR NEW.trigger_generation>OLD.trigger_generation+1
BEGIN SELECT RAISE(ABORT,'watch trigger generation requires monotonic increment'); END;
CREATE UNIQUE INDEX context_links_unique_record ON context_links(source_record_id,relation,target_record_id) WHERE target_record_id IS NOT NULL;
CREATE UNIQUE INDEX context_links_unique_session ON context_links(source_record_id,relation,target_session_id) WHERE target_session_id IS NOT NULL;
CREATE UNIQUE INDEX context_links_unique_version ON context_links(source_record_id,relation,target_version_id) WHERE target_version_id IS NOT NULL;
CREATE UNIQUE INDEX context_links_unique_episode ON context_links(source_record_id,relation,target_episode_id) WHERE target_episode_id IS NOT NULL;
CREATE UNIQUE INDEX context_links_unique_item ON context_links(source_record_id,relation,target_item_id) WHERE target_item_id IS NOT NULL;
CREATE UNIQUE INDEX context_links_unique_watch ON context_links(source_record_id,relation,target_watch_id) WHERE target_watch_id IS NOT NULL;

-- Application guards not expressible as row-local constraints:
-- * Reauthenticate even canonical result reuse; verify host call mappings,
--   exact live owner generation, source/target revision and current scope.
-- * Confirmations check prior user-message seq with pending/needs_clarification;
--   persist rejected request result rather than automatically approving later.
-- * Resolve only semantically related later user input in the current Run,
--   after any necessary cancellation/replacement effects commit atomically.
-- * Financial JSON schema uses decimal strings; STRICT TEXT alone coerces
--   numeric bindings, so never pass JavaScript number for financial values.
-- * Bind sender-stop evidence to actual process/handle exit, never lease expiry.
-- * View replacement_map_json stores {kind:'remove'|'replace',old_item_refs,
--   new_item_refs}; remove has an empty new set, replace supports split/merge.
--   Core validates disjoint groups, full old-member coverage with retained IDs,
--   current-view CAS and a nonempty final display; never seal an empty view or
--   equate system removal with user rejection or cancellation of sent orders.
-- * Session default-version application and Episode pinned-version changes
--   require the explicit system decision scope and append context provenance.
-- * Watch/Outbox scan their own indexed deadlines; no mirroring into jobs.
-- * Use max(seq)+1 under BEGIN IMMEDIATE for Inbox; no Session heartbeat write.
-- * Raw receipts are redacted context records, not another execution authority.
-- #66 roles keep reading and writing this table on already-open connections.
CREATE TABLE model_config_changes (
    version INTEGER PRIMARY KEY CHECK (version IN (1, 2)),
    expected_version INTEGER NOT NULL CHECK (expected_version = version - 1),
    request_id TEXT NOT NULL UNIQUE CHECK (length(request_id) BETWEEN 1 AND 128),
    fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
    action TEXT NOT NULL,
    selection_json TEXT,
    changed_at INTEGER NOT NULL CHECK (changed_at >= 0),
    CHECK ((version = 1 AND action = 'import' AND selection_json IS NOT NULL AND json_valid(selection_json))
        OR (version = 2 AND action = 'disable' AND selection_json IS NULL))
) STRICT;
CREATE TRIGGER model_config_changes_no_update BEFORE UPDATE ON model_config_changes BEGIN SELECT RAISE(ABORT,'immutable model change'); END;
CREATE TRIGGER model_config_changes_no_delete BEFORE DELETE ON model_config_changes BEGIN SELECT RAISE(ABORT,'preserve model change'); END;

CREATE TABLE model_config_updates (
    version INTEGER PRIMARY KEY CHECK (version >= 1),
    expected_version INTEGER NOT NULL CHECK (expected_version = version - 1),
    request_id TEXT NOT NULL UNIQUE CHECK (length(request_id) BETWEEN 1 AND 128),
    fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
    action TEXT NOT NULL,
    selection_json TEXT,
    changed_at INTEGER NOT NULL CHECK (changed_at >= 0),
    apply_state TEXT NOT NULL CHECK (apply_state IN ('pending', 'applied', 'failed')),
    CHECK ((version = 1 AND action = 'import' AND selection_json IS NOT NULL AND json_valid(selection_json))
        OR (version > 1 AND action = 'apply' AND selection_json IS NOT NULL AND json_valid(selection_json))
        OR (version > 1 AND action = 'disable' AND selection_json IS NULL AND apply_state = 'applied'))
) STRICT;
-- A #66 stop has receipt version 2. Its logical version follows all candidates,
-- and is stable because the compatibility row prevents further writes.
CREATE VIEW model_config_history AS
    SELECT version, action, selection_json, apply_state, request_id, fingerprint, version AS receipt_version
      FROM model_config_updates
    UNION ALL
    SELECT CASE WHEN c.action = 'disable' THEN max(c.version, coalesce((SELECT max(version) + 1 FROM model_config_updates), 2))
                ELSE c.version END,
           c.action, c.selection_json, 'applied', c.request_id, c.fingerprint, c.version
      FROM model_config_changes c WHERE NOT EXISTS (SELECT 1 FROM model_config_updates u WHERE u.request_id = c.request_id);

CREATE TRIGGER model_config_updates_insert_in_order BEFORE INSERT ON model_config_updates
WHEN NEW.expected_version != coalesce((SELECT max(version) FROM model_config_history), 0)
  OR EXISTS (SELECT 1 FROM model_config_changes WHERE version = 2 OR request_id = NEW.request_id)
BEGIN SELECT RAISE(ABORT,'outdated or disabled model change'); END;
CREATE TRIGGER model_config_updates_update_pending BEFORE UPDATE ON model_config_updates
WHEN NEW.version IS NOT OLD.version OR NEW.expected_version IS NOT OLD.expected_version
  OR NEW.request_id IS NOT OLD.request_id OR NEW.fingerprint IS NOT OLD.fingerprint
  OR NEW.action IS NOT OLD.action OR NEW.selection_json IS NOT OLD.selection_json OR NEW.changed_at IS NOT OLD.changed_at
  OR OLD.apply_state != 'pending' OR NEW.apply_state NOT IN ('applied', 'failed')
  OR OLD.version != (SELECT max(version) FROM model_config_history)
BEGIN SELECT RAISE(ABORT,'immutable or outdated model change'); END;
CREATE TRIGGER model_config_updates_no_delete BEFORE DELETE ON model_config_updates BEGIN SELECT RAISE(ABORT,'preserve model change'); END;

CREATE TRIGGER model_config_changes_insert_compatible BEFORE INSERT ON model_config_changes
WHEN EXISTS (SELECT 1 FROM model_config_updates u
    WHERE (NEW.request_id = u.request_id OR (NEW.version = 1 AND u.version = 1))
      AND (u.apply_state != 'applied' OR u.action != NEW.action OR u.request_id != NEW.request_id OR u.fingerprint != NEW.fingerprint))
BEGIN SELECT RAISE(ABORT,'conflicting model change'); END;
CREATE TRIGGER model_config_updates_publish_on_insert AFTER INSERT ON model_config_updates
WHEN NEW.apply_state = 'applied' AND NEW.action IN ('import', 'disable')
BEGIN
    INSERT INTO model_config_changes (version, expected_version, request_id, fingerprint, action, selection_json, changed_at)
    VALUES (CASE NEW.action WHEN 'import' THEN 1 ELSE 2 END, CASE NEW.action WHEN 'import' THEN 0 ELSE 1 END,
        NEW.request_id, NEW.fingerprint, NEW.action, NEW.selection_json, NEW.changed_at);
END;
CREATE TRIGGER model_config_updates_publish_import AFTER UPDATE ON model_config_updates
WHEN NEW.action = 'import' AND NEW.apply_state = 'applied'
BEGIN
    INSERT INTO model_config_changes (version, expected_version, request_id, fingerprint, action, selection_json, changed_at)
    VALUES (1, 0, NEW.request_id, NEW.fingerprint, NEW.action, NEW.selection_json, NEW.changed_at);
END;

CREATE TABLE session_model_config_changes (
    session_id TEXT NOT NULL REFERENCES trading_sessions(id),
    version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    expected_version INTEGER NOT NULL CHECK (expected_version=version-1),
    request_id TEXT NOT NULL UNIQUE CHECK (length(request_id) BETWEEN 1 AND 128),
    fingerprint TEXT NOT NULL CHECK (length(fingerprint)=64),
    selection_json TEXT,
    changed_at INTEGER NOT NULL CHECK (changed_at>=0),
    apply_state TEXT NOT NULL CHECK (apply_state IN ('pending','applied','failed')),
    PRIMARY KEY (session_id,version),
    CHECK ((selection_json IS NULL AND apply_state='applied') OR
           (selection_json IS NOT NULL AND json_valid(selection_json)))
) STRICT;
CREATE TRIGGER session_model_config_changes_insert_in_order BEFORE INSERT ON session_model_config_changes
WHEN NEW.expected_version != coalesce((SELECT max(version) FROM session_model_config_changes WHERE session_id=NEW.session_id),0)
BEGIN SELECT RAISE(ABORT,'outdated session model change'); END;
CREATE TRIGGER session_model_config_changes_update_pending BEFORE UPDATE ON session_model_config_changes
WHEN NEW.session_id IS NOT OLD.session_id OR NEW.version IS NOT OLD.version OR NEW.expected_version IS NOT OLD.expected_version
  OR NEW.request_id IS NOT OLD.request_id OR NEW.fingerprint IS NOT OLD.fingerprint
  OR NEW.selection_json IS NOT OLD.selection_json OR NEW.changed_at IS NOT OLD.changed_at
  OR OLD.apply_state!='pending' OR NEW.apply_state NOT IN ('applied','failed')
  OR OLD.version!=(SELECT max(version) FROM session_model_config_changes WHERE session_id=OLD.session_id)
BEGIN SELECT RAISE(ABORT,'immutable or outdated session model change'); END;
CREATE TRIGGER session_model_config_changes_no_delete BEFORE DELETE ON session_model_config_changes
BEGIN SELECT RAISE(ABORT,'preserve session model change'); END;

CREATE TABLE run_model_bindings (
    run_id TEXT PRIMARY KEY REFERENCES agent_runs(id),
    binding_json TEXT NOT NULL CHECK (json_valid(binding_json))
) STRICT;
CREATE TRIGGER run_model_bindings_no_update BEFORE UPDATE ON run_model_bindings BEGIN SELECT RAISE(ABORT,'immutable Run model binding'); END;
CREATE TRIGGER run_model_bindings_no_delete BEFORE DELETE ON run_model_bindings BEGIN SELECT RAISE(ABORT,'preserve Run model binding'); END;

CREATE TABLE exchange_connections (
    id TEXT PRIMARY KEY,
    exchange TEXT NOT NULL CHECK (exchange IN ('hyperliquid','backpack')),
    network TEXT NOT NULL CHECK (network IN ('MAINNET','TESTNET')),
    master_address TEXT NOT NULL,
    credential_ref TEXT,
    state TEXT NOT NULL CHECK (state IN ('unavailable','active','disabled')),
    desired_version INTEGER NOT NULL CHECK (desired_version >= 1),
    effective_version INTEGER CHECK (effective_version BETWEEN 1 AND desired_version),
    legacy_account_id TEXT REFERENCES accounts(id),
    UNIQUE (exchange,network,master_address),
    CHECK (exchange != 'hyperliquid' OR credential_ref IS NULL),
    CHECK ((state = 'unavailable') = (effective_version IS NULL))
) STRICT;
CREATE UNIQUE INDEX one_import_per_exchange ON exchange_connections(exchange) WHERE legacy_account_id IS NOT NULL;
CREATE TRIGGER exchange_connections_identity_immutable BEFORE UPDATE ON exchange_connections
WHEN NEW.id IS NOT OLD.id OR NEW.exchange IS NOT OLD.exchange OR NEW.network IS NOT OLD.network
  OR NEW.master_address IS NOT OLD.master_address OR (OLD.legacy_account_id IS NOT NULL AND NEW.legacy_account_id IS NOT OLD.legacy_account_id)
  OR OLD.state = 'disabled'
BEGIN SELECT RAISE(ABORT,'immutable or disabled connection'); END;
CREATE TRIGGER exchange_connections_no_delete BEFORE DELETE ON exchange_connections
BEGIN SELECT RAISE(ABORT,'preserve connection'); END;

CREATE TABLE exchange_connection_accounts (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id),
    connection_id TEXT NOT NULL REFERENCES exchange_connections(id),
    role TEXT NOT NULL CHECK (role IN ('main','sub')),
    alias TEXT CHECK (length(alias) BETWEEN 1 AND 128),
    present INTEGER NOT NULL CHECK (present IN (0,1)),
    CHECK (role = 'sub' OR (alias IS NULL AND present = 1))
) STRICT;
CREATE INDEX exchange_connection_accounts_by_connection ON exchange_connection_accounts(connection_id);
CREATE TRIGGER exchange_connection_accounts_validate BEFORE INSERT ON exchange_connection_accounts
WHEN NOT EXISTS (SELECT 1 FROM accounts a JOIN exchange_connections c ON c.id=NEW.connection_id
  WHERE a.id=NEW.account_id AND a.exchange=c.exchange AND a.network=c.network
    AND (NEW.role='main')=(lower(a.external_account_id)=c.master_address))
BEGIN SELECT RAISE(ABORT,'account does not match connection'); END;
CREATE TRIGGER exchange_connection_accounts_identity_immutable BEFORE UPDATE ON exchange_connection_accounts
WHEN NEW.account_id IS NOT OLD.account_id OR NEW.connection_id IS NOT OLD.connection_id OR NEW.role IS NOT OLD.role
BEGIN SELECT RAISE(ABORT,'immutable account ownership'); END;
CREATE TRIGGER exchange_connection_accounts_no_delete BEFORE DELETE ON exchange_connection_accounts
BEGIN SELECT RAISE(ABORT,'preserve account ownership'); END;

CREATE TABLE exchange_connection_changes (
    connection_id TEXT NOT NULL REFERENCES exchange_connections(id),
    version INTEGER NOT NULL CHECK (version >= 1),
    request_id TEXT NOT NULL UNIQUE CHECK (length(request_id) BETWEEN 1 AND 128),
    fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
    action TEXT NOT NULL CHECK (action IN ('connect','import','sync','disable')),
    apply_state TEXT NOT NULL CHECK (apply_state IN ('pending','applied','failed')),
    failure_reason TEXT,
    requested_at INTEGER NOT NULL CHECK (requested_at >= 0),
    finished_at INTEGER CHECK (finished_at >= requested_at),
    PRIMARY KEY (connection_id,version),
    CHECK ((apply_state = 'pending') = (finished_at IS NULL)),
    CHECK ((apply_state = 'failed') = (failure_reason IS NOT NULL))
) STRICT;
CREATE TRIGGER exchange_connection_changes_update_pending BEFORE UPDATE ON exchange_connection_changes
WHEN NEW.connection_id IS NOT OLD.connection_id OR NEW.version IS NOT OLD.version OR NEW.request_id IS NOT OLD.request_id
  OR NEW.fingerprint IS NOT OLD.fingerprint OR NEW.action IS NOT OLD.action OR NEW.requested_at IS NOT OLD.requested_at
  OR OLD.apply_state!='pending' OR NEW.apply_state='pending'
BEGIN SELECT RAISE(ABORT,'immutable connection change'); END;
CREATE TRIGGER exchange_connection_changes_no_delete BEFORE DELETE ON exchange_connection_changes
BEGIN SELECT RAISE(ABORT,'preserve connection change'); END;

CREATE TABLE telegram_config_changes (
    version INTEGER PRIMARY KEY CHECK (version BETWEEN 1 AND 9007199254740991),
    expected_version INTEGER NOT NULL CHECK (expected_version=version-1),
    request_id TEXT NOT NULL UNIQUE CHECK (length(request_id) BETWEEN 1 AND 128),
    fingerprint TEXT NOT NULL CHECK (length(fingerprint)=64),
    operation_json TEXT NOT NULL CHECK (json_valid(operation_json)),
    settings_json TEXT NOT NULL CHECK (json_valid(settings_json) AND json_type(settings_json)='object'),
    revoked_credential_ref TEXT CHECK (revoked_credential_ref IS NULL OR length(revoked_credential_ref)=36),
    changed_at INTEGER NOT NULL CHECK (changed_at>=0),
    apply_state TEXT NOT NULL CHECK (apply_state IN ('pending','applied','failed')),
    failure_reason TEXT CHECK (failure_reason IN ('CREDENTIAL_UNAVAILABLE','BOT_IDENTITY_MISMATCH','BOT_VERIFICATION_FAILED')),
    CHECK ((apply_state='failed')=(failure_reason IS NOT NULL))
) STRICT;
CREATE INDEX telegram_config_applied_version ON telegram_config_changes(version) WHERE apply_state='applied';
CREATE TRIGGER telegram_config_changes_insert_in_order BEFORE INSERT ON telegram_config_changes
WHEN NEW.expected_version!=coalesce((SELECT max(version) FROM telegram_config_changes),0)
BEGIN SELECT RAISE(ABORT,'outdated Telegram configuration'); END;
CREATE TRIGGER telegram_config_changes_settle_latest BEFORE UPDATE ON telegram_config_changes
WHEN OLD.apply_state!='pending' OR NEW.apply_state NOT IN ('applied','failed')
  OR OLD.version!=(SELECT max(version) FROM telegram_config_changes)
  OR NEW.version IS NOT OLD.version OR NEW.expected_version IS NOT OLD.expected_version
  OR NEW.request_id IS NOT OLD.request_id OR NEW.fingerprint IS NOT OLD.fingerprint
  OR NEW.operation_json IS NOT OLD.operation_json OR NEW.settings_json IS NOT OLD.settings_json
  OR NEW.changed_at IS NOT OLD.changed_at OR NEW.revoked_credential_ref IS NOT OLD.revoked_credential_ref
BEGIN SELECT RAISE(ABORT,'immutable or outdated Telegram configuration'); END;
CREATE TRIGGER telegram_config_changes_no_delete BEFORE DELETE ON telegram_config_changes
BEGIN SELECT RAISE(ABORT,'preserve Telegram configuration change'); END;

-- Model provider resources.
CREATE TABLE model_providers (
    name TEXT PRIMARY KEY CHECK (length(name) BETWEEN 1 AND 64),
    definition_json TEXT NOT NULL CHECK (json_valid(definition_json)),
    version INTEGER NOT NULL CHECK (version IN (1,2))
) STRICT;
CREATE TABLE model_provider_requests (
    request_id TEXT PRIMARY KEY CHECK (length(request_id) BETWEEN 1 AND 128),
    provider_name TEXT NOT NULL REFERENCES model_providers(name),
    fingerprint TEXT NOT NULL CHECK (length(fingerprint)=64),
    action TEXT NOT NULL CHECK (action IN ('add','disable','test')),
    receipt_json TEXT NOT NULL CHECK (json_valid(receipt_json))
) STRICT;
CREATE TRIGGER model_providers_disable_only BEFORE UPDATE ON model_providers
WHEN NEW.name IS NOT OLD.name OR NEW.definition_json IS NOT OLD.definition_json OR OLD.version != 1 OR NEW.version != 2
BEGIN SELECT RAISE(ABORT,'immutable model provider'); END;
CREATE TRIGGER model_providers_no_delete BEFORE DELETE ON model_providers
BEGIN SELECT RAISE(ABORT,'preserve model provider identity'); END;
CREATE TRIGGER model_provider_requests_no_delete BEFORE DELETE ON model_provider_requests
BEGIN SELECT RAISE(ABORT,'preserve model provider receipt'); END;
CREATE TRIGGER model_provider_requests_update_test BEFORE UPDATE ON model_provider_requests
WHEN NEW.request_id IS NOT OLD.request_id OR NEW.provider_name IS NOT OLD.provider_name OR NEW.fingerprint IS NOT OLD.fingerprint
  OR NEW.action IS NOT OLD.action OR OLD.action != 'test' OR json_extract(OLD.receipt_json,'$.outcome') != 'unknown'
  OR json_extract(NEW.receipt_json,'$.outcome') NOT IN ('passed','unavailable','failed','timeout')
  OR json_remove(NEW.receipt_json,'$.outcome') IS NOT json_remove(OLD.receipt_json,'$.outcome')
BEGIN SELECT RAISE(ABORT,'immutable model provider receipt'); END;

CREATE TABLE provider_test_requests (
    request_id TEXT PRIMARY KEY CHECK (length(request_id) BETWEEN 1 AND 128),
    fingerprint TEXT NOT NULL CHECK (length(fingerprint)=64),
    receipt_json TEXT NOT NULL CHECK (json_valid(receipt_json))
) STRICT;
CREATE TRIGGER provider_test_requests_no_delete BEFORE DELETE ON provider_test_requests
BEGIN SELECT RAISE(ABORT,'preserve provider test receipt'); END;
CREATE TRIGGER provider_test_requests_finish_once BEFORE UPDATE ON provider_test_requests
WHEN NEW.request_id IS NOT OLD.request_id OR NEW.fingerprint IS NOT OLD.fingerprint
  OR json_extract(OLD.receipt_json,'$.outcome') IS NOT 'unknown'
  OR coalesce(json_extract(NEW.receipt_json,'$.outcome'),'') NOT IN ('passed','unavailable','failed','timeout')
  OR json_remove(NEW.receipt_json,'$.outcome') IS NOT json_remove(OLD.receipt_json,'$.outcome')
BEGIN SELECT RAISE(ABORT,'immutable provider test receipt'); END;

CREATE TABLE market_studies (
    task_ref TEXT NOT NULL REFERENCES inbox_events(id),
    revision INTEGER NOT NULL CHECK (revision >= 1),
    session_id TEXT NOT NULL REFERENCES trading_sessions(id),
    tool_call_id TEXT NOT NULL REFERENCES tool_calls(id),
    options_json TEXT NOT NULL CHECK (json_valid(options_json)),
    status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled')),
    completed_pages INTEGER NOT NULL DEFAULT 0 CHECK (completed_pages >= 0),
    total_pages INTEGER NOT NULL DEFAULT 0 CHECK (total_pages >= completed_pages),
    summary TEXT NOT NULL DEFAULT '',
    highlights_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(highlights_json) = 'array'),
    artifact_json TEXT CHECK (artifact_json IS NULL OR json_valid(artifact_json)),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    PRIMARY KEY(task_ref,revision),
    CHECK ((status='completed')=(artifact_json IS NOT NULL))
) STRICT;
CREATE INDEX market_studies_history ON market_studies(session_id,created_at DESC,task_ref DESC);
CREATE INDEX market_studies_page ON market_studies(session_id);
CREATE INDEX market_studies_pending ON market_studies(created_at) WHERE status IN ('queued','running');
CREATE UNIQUE INDEX market_studies_live ON market_studies(task_ref) WHERE status IN ('queued','running');
CREATE TRIGGER market_studies_no_delete BEFORE DELETE ON market_studies
BEGIN SELECT RAISE(ABORT,'preserve study history'); END;
CREATE TRIGGER market_studies_guard BEFORE UPDATE ON market_studies
WHEN OLD.status NOT IN ('queued','running') OR OLD.task_ref IS NOT NEW.task_ref OR OLD.revision IS NOT NEW.revision
  OR OLD.session_id IS NOT NEW.session_id OR OLD.tool_call_id IS NOT NEW.tool_call_id OR OLD.options_json IS NOT NEW.options_json
  OR OLD.created_at IS NOT NEW.created_at OR OLD.updated_at > NEW.updated_at
BEGIN SELECT RAISE(ABORT,'immutable study identity or outcome'); END;

CREATE TABLE study_analyses (
    run_ref TEXT PRIMARY KEY,
    task_ref TEXT NOT NULL,
    revision INTEGER NOT NULL,
    question TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued','generating','running','completed','cancelled','failed')),
    request_id TEXT NOT NULL UNIQUE,
    event_ref TEXT UNIQUE REFERENCES inbox_events(id),
    evidence_sha256 TEXT,
    reply_sha256 TEXT,
    started_at INTEGER,
    code TEXT,
    result_json TEXT CHECK (result_json IS NULL OR json_type(result_json)='object'),
    error TEXT,
    FOREIGN KEY(task_ref,revision) REFERENCES market_studies(task_ref,revision),
    CHECK ((status='completed')=(result_json IS NOT NULL)),
    CHECK ((status='failed')=(error IS NOT NULL)),
    CHECK (status NOT IN ('generating','running','completed') OR
           (event_ref IS NOT NULL AND evidence_sha256 IS NOT NULL AND started_at IS NOT NULL)),
    CHECK ((code IS NULL)=(reply_sha256 IS NULL)),
    CHECK (status NOT IN ('running','completed') OR code IS NOT NULL)
) STRICT;
CREATE TRIGGER study_analyses_no_delete BEFORE DELETE ON study_analyses
BEGIN SELECT RAISE(ABORT,'cannot delete analysis'); END;
CREATE TRIGGER study_analyses_guard BEFORE UPDATE ON study_analyses
WHEN OLD.status IN ('completed','failed','cancelled') OR OLD.run_ref IS NOT NEW.run_ref
  OR OLD.task_ref IS NOT NEW.task_ref OR OLD.revision IS NOT NEW.revision
  OR OLD.request_id IS NOT NEW.request_id OR OLD.question IS NOT NEW.question
  OR (OLD.event_ref IS NOT NULL AND (OLD.event_ref IS NOT NEW.event_ref OR OLD.started_at IS NOT NEW.started_at
    OR OLD.evidence_sha256 IS NOT NEW.evidence_sha256))
  OR (OLD.code IS NOT NULL AND (OLD.code IS NOT NEW.code OR OLD.reply_sha256 IS NOT NEW.reply_sha256))
  OR (NEW.status NOT IN ('cancelled','failed') AND NOT ((OLD.status='queued' AND NEW.status='generating')
    OR (OLD.status='generating' AND NEW.status='running') OR (OLD.status='running' AND NEW.status='completed')))
BEGIN SELECT RAISE(ABORT,'immutable analysis identity or outcome'); END;
CREATE INDEX study_analyses_history ON study_analyses(task_ref,revision);
CREATE UNIQUE INDEX study_analyses_live ON study_analyses(task_ref,revision) WHERE status IN ('queued','generating','running');

CREATE TABLE research_skill_versions (
    skill TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version > 0),
    summary TEXT,
    instructions TEXT,
    request_id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (skill, version),
    CHECK ((summary IS NULL AND instructions IS NULL) OR
      (summary IS NOT NULL AND instructions IS NOT NULL AND length(summary)>0 AND length(instructions)>0))
) STRICT;
CREATE TRIGGER research_skill_versions_no_update BEFORE UPDATE ON research_skill_versions
BEGIN SELECT RAISE(ABORT,'immutable research skill version'); END;
CREATE TRIGGER research_skill_versions_no_delete BEFORE DELETE ON research_skill_versions
BEGIN SELECT RAISE(ABORT,'immutable research skill version'); END;

-- Research runtime migration
ALTER TABLE agent_runs ADD COLUMN research INTEGER NOT NULL DEFAULT 0 CHECK (research IN (0,1));
ALTER TABLE jobs ADD COLUMN research INTEGER NOT NULL DEFAULT 0 CHECK (research=0 OR (research=1 AND kind='session_driver'));
DROP INDEX one_live_run_per_scope;
DROP INDEX one_live_scope_driver;
CREATE UNIQUE INDEX one_live_run_per_scope ON agent_runs(scope_id,research) WHERE status IN ('queued','running');
CREATE UNIQUE INDEX one_live_scope_driver ON jobs(scope_id,research)
  WHERE kind='session_driver' AND status IN ('queued','running');
ALTER TABLE market_studies ADD COLUMN pages_json TEXT CHECK (pages_json IS NULL OR json_type(pages_json)='object');

-- Personal conversation migration
DROP INDEX one_general_scope;
CREATE TABLE personal_main_conversation (
    singleton INTEGER PRIMARY KEY CHECK (singleton=1),
    scope_id TEXT NOT NULL REFERENCES conversation_scopes(id)
) STRICT;
CREATE TRIGGER personal_main_conversation_insert BEFORE INSERT ON personal_main_conversation
WHEN NOT EXISTS (SELECT 1 FROM conversation_scopes WHERE id=NEW.scope_id AND kind='general')
BEGIN SELECT RAISE(ABORT,'Personal main conversation must be General'); END;
CREATE TRIGGER personal_main_conversation_update BEFORE UPDATE OF scope_id ON personal_main_conversation
WHEN NOT EXISTS (SELECT 1 FROM conversation_scopes WHERE id=NEW.scope_id AND kind='general')
BEGIN SELECT RAISE(ABORT,'Personal main conversation must be General'); END;
CREATE TRIGGER personal_main_conversation_no_delete BEFORE DELETE ON personal_main_conversation
BEGIN SELECT RAISE(ABORT,'preserve Personal main conversation'); END;

-- Side chat migration
CREATE TABLE side_chats (
    parent_scope_id TEXT PRIMARY KEY REFERENCES conversation_scopes(id),
    scope_id TEXT NOT NULL UNIQUE REFERENCES conversation_scopes(id),
    before_seq INTEGER NOT NULL CHECK (before_seq >= 1),
    CHECK (parent_scope_id <> scope_id)
) STRICT;
CREATE TRIGGER side_chats_scope_guard BEFORE INSERT ON side_chats
WHEN NOT EXISTS (SELECT 1 FROM conversation_scopes WHERE id=NEW.scope_id AND kind='general')
  OR EXISTS (SELECT 1 FROM personal_main_conversation WHERE scope_id=NEW.scope_id)
  OR EXISTS (SELECT 1 FROM side_chats WHERE scope_id=NEW.parent_scope_id OR parent_scope_id=NEW.scope_id)
BEGIN SELECT RAISE(ABORT,'invalid side chat scope'); END;
CREATE TRIGGER side_chats_no_update BEFORE UPDATE ON side_chats
BEGIN SELECT RAISE(ABORT,'immutable side chat source'); END;
CREATE TRIGGER side_chats_no_delete BEFORE DELETE ON side_chats
BEGIN SELECT RAISE(ABORT,'preserve side chat source'); END;

-- Client workspace migration
CREATE TABLE workspace_operations (
    session_id TEXT NOT NULL REFERENCES trading_sessions(id),
    principal_id TEXT NOT NULL CHECK (length(principal_id) > 0),
    cursor INTEGER NOT NULL CHECK (cursor BETWEEN 1 AND 9007199254740991),
    op_id TEXT NOT NULL CHECK (length(op_id) = 36),
    annotation_ref TEXT NOT NULL CHECK (length(annotation_ref) = 36),
    revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    deleted INTEGER NOT NULL CHECK (deleted IN (0,1)),
    value_json TEXT NOT NULL CHECK (json_type(value_json) = 'object'),
    request_digest TEXT NOT NULL CHECK (length(request_digest) = 64),
    PRIMARY KEY (session_id, principal_id, cursor),
    UNIQUE (session_id, principal_id, op_id),
    UNIQUE (session_id, principal_id, annotation_ref, revision)
) STRICT, WITHOUT ROWID;
CREATE TRIGGER workspace_operations_no_update BEFORE UPDATE ON workspace_operations
BEGIN SELECT RAISE(ABORT,'immutable workspace operation'); END;
CREATE TRIGGER workspace_operations_no_delete BEFORE DELETE ON workspace_operations
BEGIN SELECT RAISE(ABORT,'preserve workspace operation'); END;

PRAGMA user_version = 1;
COMMIT;
