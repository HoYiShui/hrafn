## TypeScript And Rust Module Size

- Try to avoid creating long TypeScript or Rust files (>1000 LOC). If a file grows
  this large, consider whether it should be broken up into smaller modules that
  are logically organized.

- This applies to production code. Test files are expected to be much longer,
  and length alone is not a reason to split one: a long test file is usually
  just thorough coverage plus the fakes it drives, which is what we want. Split
  one only when there is a real reason, such as a harness a second module needs
  to share, and do it in its own commit rather than inside a feature change.

## Function Naming Standard

### 1. Scope and general rule

Use this standard for functions that express a domain operation.

A function name must describe the operation visible to its caller.
Treat a method's receiver as the object when it provides enough context.

Use this structure when its parts clarify the operation:

`<verb>_<object>[_<scope>][_<source-or-target>][_<condition-or-limit>]`

Use the shortest name that makes the operation clear to the caller.

Use `snake_case` for TypeScript domain-operation functions, methods, and
project-owned protocol fields, consistent with SQLite column names and future
Rust client fields. Type and interface names retain `PascalCase`.

Preserve required names for external framework or SDK callbacks and external
protocol fields, including `camelCase` where required for compatibility.
For other properties and constructors, follow established project and language
conventions.

### 2. Action verb

Read the requirements and documentation to identify the operation.

In an existing project, examine related implementations and public interfaces.
Use an established verb when it describes the same operation.

If the project has no clear verb for the operation, use the rules below.

Start a command function name with one specific action verb.
Use the same verb for the same operation in new interfaces.

- Use `get` to retrieve one identified object.
- Use `list` to retrieve a collection.
- Use `is`, `has`, `can`, or `should` for a Boolean result.
- Use `build` or `create` to construct a new value or entity.
- Use `start` to begin a lifecycle.
- Use `record` to store an observed fact.
- Use `mark` to set a state marker.
- Use `apply` to commit a prepared decision or change.
- Use `update` to change fields of an existing entity.
- Use `clear` to remove a value or association.
- Use `reset` to restore a baseline or initial condition.
- Use `remove` to remove an entity from a collection.
- Use `delete` only when the operation destroys persisted data.
- Use `restore` to recover a previous state.
- Use `resume` to continue a suspended lifecycle.
- Use `ensure` only when success guarantees the stated postcondition.

Do not use generic verbs such as `handle`, `process`, `do`, or `manage`
when a more specific verb is available.

### 3. Object

Read the project documentation to identify the domain object.

In an existing project, examine domain types, implementations, and public
interfaces. Use an established term when it identifies the same object.

If the project uses different terms for one object, select the clearest term.
Use that term consistently in new interfaces.

Put the object term after the action verb.

Example:

- Use `goal` in all Goal operations.
  - Do not alternate between `goal`, `task`, and `job`.

- Use `report` for a research report: `build_report`, `get_report`.

### 4. Scope

Add the scope when the same action has different behavior in different
states or lifecycles.

Examples:

- `account_active_goal_progress`
- `account_idle_goal_progress`
- `mark_current_turn_goal_active`

Name each scope that changes behavior. 
Use separate functions when a Boolean parameter selects different lifecycle behavior.

### 5. Condition

Add `if_<condition>` when the primary action can correctly become a no-op.

Examples:

- `continue_if_idle`
- `inject_if_running`
- `remove_thread_if_matches`
- `record_terminal_if_status_changed`

The condition must describe the condition that controls the action.

Do not use an unconditional name for a conditional action.

### 6. Source and target

Use `from_<source>` when the source determines the result.

Use `to_<target>` when the target determines the operation.

Use `for_<purpose>` when the function produces a purpose-specific value.

Examples:

- `fork_thread_from_history`
- `thread_store_from_config`
- `current_goal_status_for_metrics`

### 7. Limits

Put an important operational limit in the function name.

Examples:

- `shutdown_all_threads_bounded`
- `read_with_timeout`
- `retry_up_to_limit`

Make partial completion clear in the name when callers must account for it.

### 8. Side effects

Use a mutation verb when the function changes state.

Reserve `get`, `list`, `is`, `has`, `can`, or `should` for functions without externally visible state changes.

Name persistence, deletion, network submission, or lifecycle changes when these effects matter to callers.

### 9. Boolean functions

Write a Boolean function name as a proposition.

Good:

- `is_enabled`
- `has_thread_goal_continuation_deferral`
- `should_clear_active_goal`
- `can_stop`

Bad:

- `check_enabled`
- `goal_status`
- `validate_state`

The caller must be able to read the expression as a true-or-false statement.

### 10. Test-only functions

Add `_for_tests` to a function that ordinary production code must not use.

Example:

- `set_thread_manager_test_mode_for_tests`

Do not rely only on a comment to mark a test-only interface.

### 11. One responsibility

A function name must contain one primary action.

If the correct name needs `and`, split the function when practical.

Keep a combined function only when the operations form one required atomic
transaction.

If the function keeps multiple actions for atomicity, document that
invariant.

### 12. Review test

Inspect the function's behavior and contract.
Then read a representative call without opening the implementation.

The name passes review when the call makes the domain operation clear.
Use these questions when they apply:

1. Is the action clear?
2. Is the object clear from the name or the method's receiver?
3. Is a state or lifecycle scope clear when it changes the behavior?
4. Is a no-op condition clear when callers need to account for it?
5. Does the name indicate an externally visible state change?
6. Is an operational limit clear when callers need to account for partial completion?

Include a detail in the name when it changes how a caller understands or uses
the operation.

## Commit Message Standard

Use Conventional Commits for commits created in this repository.

Format: `<type>[optional scope][!]: <description>`

Use a lowercase type and a short, imperative English description without
a trailing period. The scope is optional. Use one scope only when it clearly
identifies the primary area; omit it for changes spanning multiple areas.

Types:
- `feat`: add user-visible behavior or capability
- `fix`: correct incorrect behavior
- `docs`: change documentation only
- `refactor`: change code structure without changing behavior
- `test`: add or change tests without changing production behavior
- `perf`: improve measured performance
- `build`: change dependencies, packaging, or build configuration
- `ci`: change CI configuration
- `chore`: maintenance that fits none of the above

Preferred scopes, when useful: `store`, `contracts`, `runtime`, `tool-runtime`,
`trading`, `agent`, `reconciler`, `watch`, `context`, `delivery`, `adapters`,
`desktop`, `docs`, `deps`. Do not invent a scope merely to fill the field.

For a breaking change, add `!` after the type or scope and explain the
migration impact in the commit body or a `BREAKING CHANGE:` footer.

Keep unrelated changes in separate commits when practical. Before committing,
review the staged diff and exclude credentials, `.env`, `.local/`, and
other ignored local files.

Examples:
- `feat(tool-runtime): validate host input before tool execution`
- `fix(runtime): preserve tool input bindings during recovery`
- `docs: clarify proposal confirmation rules`
- `build(deps): lock backend dependencies`
- `feat(contracts)!: change run event schema`
