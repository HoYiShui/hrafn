//! From desktop/ on macOS with Metal available, run
//! ```sh
//! cargo build --locked --offline --features replay-gpu,progress-replay --example window
//! HRAFN_REPLAY_WINDOW="${CARGO_TARGET_DIR:-target}/debug/examples/window" cargo test --locked --offline --test session_navigation -- --ignored --nocapture
//! ```
//! Each run saves frames and synthetic navigation state under target/navigation-<uuid>.
//! This covers GPUI rendering and input dispatch in hidden windows with a loopback fixture.
//! Visible macOS windows, system IME and side-by-side Alma interaction remain manual checks.
use serde_json::json;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
};
use uuid::Uuid;

#[test]
#[ignore = "requires the Metal window example"]
fn replay_session_navigation_for_tests() {
    let window = std::env::var_os("HRAFN_REPLAY_WINDOW").expect("path to the window example");
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join(format!("navigation-{}", Uuid::new_v4()));
    // With CARGO_TARGET_DIR outside the checkout, the local evidence directory may not exist yet.
    std::fs::create_dir_all(&root).unwrap();
    println!("Metal evidence {}", root.display());
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = server.local_addr().unwrap().port();
    let trade = Uuid::new_v4();
    let personal = Uuid::new_v4();
    let epoch = Uuid::new_v4();
    let replaced = Arc::new(AtomicBool::default());
    let changed = replaced.clone();
    let avatar_phase = Arc::new(AtomicUsize::new(0));
    let phase = avatar_phase.clone();
    let token = Uuid::new_v4();
    let worker = std::thread::spawn(move || {
        let replacement = Uuid::new_v4();
        let archive = Uuid::new_v4();
        let newer_archive = Uuid::new_v4();
        let older_archive = Uuid::new_v4();
        let avatar_message = Uuid::new_v4();
        let notice = json!({"seq":1,"input_ref":Uuid::new_v4(),"message_ref":Uuid::new_v4(),
            "received_at_ms":1760000000000_i64,"queued_at_ms":1760000001000_i64,
            "delivery":"sent","semantic_status":"processed","text":"收盘提醒",
            "event":{"kind":"discussion_timer","watch_ref":Uuid::new_v4(),"due_at_ms":1760000000000_i64}});
        for stream in server.incoming() {
            let mut stream = stream.unwrap();
            let mut reader = BufReader::new(&stream);
            let mut request = String::new();
            if reader.read_line(&mut request).unwrap() == 0 {
                continue;
            }
            let mut request = request.split_whitespace();
            let method = request.next().unwrap();
            let target = request.next().unwrap();
            let path = target.split('?').next().unwrap();
            let avatar_phase = phase.load(Ordering::SeqCst);
            let avatar_fixture = avatar_phase > 0;
            let id = if changed.load(Ordering::SeqCst) {
                replacement
            } else {
                personal
            };
            if method == "POST" {
                assert_eq!(path, "/v1/personal/main");
                assert_eq!(avatar_phase, 5, "only the explicit restore should write");
                let mut content_length = None;
                loop {
                    let mut header = String::new();
                    assert!(reader.read_line(&mut header).unwrap() > 0);
                    if header.trim().is_empty() {
                        break;
                    }
                    if let Some((name, value)) = header.split_once(':')
                        && name.eq_ignore_ascii_case("content-length")
                    {
                        content_length = Some(value.trim().parse().unwrap());
                    }
                }
                let mut body = vec![0; content_length.unwrap()];
                reader.read_exact(&mut body).unwrap();
                assert_eq!(
                    serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
                    json!({"archive":replacement,"restore":personal}),
                );
                phase.store(6, Ordering::SeqCst);
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                continue;
            }
            assert_eq!(method, "GET");
            let data = match path {
                "/v1/sessions" if avatar_phase >= 5 => {
                    let (main, past) = if avatar_phase == 5 {
                        (replacement, personal)
                    } else {
                        (personal, replacement)
                    };
                    json!({"schema_version":1,"sessions":[{"session_ref":trade,"name":"隔离复盘"}],
                        "personal":{"session_ref":main,"name":"个人助手"},
                        "personal_archives":[{"session_ref":past,"name":"个人助手"}]})
                }
                "/v1/sessions" if avatar_fixture => {
                    if avatar_phase == 3 {
                        phase.store(4, Ordering::SeqCst);
                    }
                    let main = (avatar_phase < 4).then(|| json!({"session_ref":personal,"name":"个人助手",
                        "activity":{"running":avatar_phase == 2,"awaiting_confirmation":false,"latest_message_seq":1}}));
                    let archives = if main.is_some() {
                        vec![
                            json!({"session_ref":archive,"name":"以往的主会话"}),
                            json!({"session_ref":newer_archive,"name":format!("个人助手 · {:.8}", newer_archive.to_string())}),
                            json!({"session_ref":older_archive,"name":format!("个人助手 · {:.8}", older_archive.to_string())}),
                        ]
                    } else {
                        Vec::new()
                    };
                    json!({"schema_version":1,"sessions":[{"session_ref":trade,"name":"隔离复盘"}],
                        "personal":main,"personal_archives":archives})
                }
                "/v1/sessions" => {
                    json!({"schema_version":1,"sessions":[{"session_ref":trade,"name":"隔离复盘",
                    "activity":{"running":true,"awaiting_confirmation":false,"latest_activity_ms":1760000000000_i64}}],
                    "personal":{"session_ref":id,"name":"个人助手"}})
                }
                "/v1/personal/messages" if avatar_phase >= 5 => {
                    let id = [personal, replacement]
                        .into_iter()
                        .find(|id| target.ends_with(&format!("&conversation={id}")))
                        .unwrap_or_else(|| panic!("{target}"));
                    json!({"schema_version":1,"session_ref":id,"name":"个人助手","binding_epoch":epoch,
                        "messages":[],"next_before":null})
                }
                "/v1/personal/messages" if avatar_fixture => {
                    if target.ends_with(&format!("&conversation={personal}")) {
                        json!({"schema_version":1,"session_ref":personal,"name":"个人助手",
                            "messages":[{"session_ref":personal,"seq":1,"event_ref":avatar_message,
                                "request_id":avatar_message,"text":"隔离主会话","result":{"state":"reply","text":"已读取"}}],
                            "next_before":null})
                    } else {
                        let id = [archive, newer_archive, older_archive]
                            .into_iter()
                            .find(|id| target.ends_with(&format!("&conversation={id}")))
                            .unwrap_or_else(|| panic!("{target}"));
                        let name = if id == archive {
                            "以往的主会话"
                        } else {
                            "个人助手"
                        };
                        json!({"schema_version":1,"session_ref":id,"name":name,"messages":[],"next_before":null})
                    }
                }
                "/v1/personal/messages" => {
                    json!({"schema_version":1,"session_ref":id,"name":"个人助手","binding_epoch":epoch,"messages":[],"next_before":null})
                }
                p if p == format!("/v1/sessions/{trade}/messages") => {
                    json!({"schema_version":1,"session_ref":trade,"name":"隔离复盘","messages":[],"next_before":null})
                }
                p if p == format!("/v1/sessions/{trade}") => {
                    json!({"schema_version":1,"kind":"session_history_page","session_ref":trade,"next_cursor":null,"watches":[],"follow_up":[notice]})
                }
                _ => json!(null),
            };
            let status = if data.is_null() {
                "404 Not Found"
            } else {
                "200 OK"
            };
            let body = data.to_string();
            let _ = write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });
    let run = |name: &str, online: bool, commands: &[&str]| {
        let mut cmd = Command::new(&window);
        cmd.env_remove("API_PORT")
            .env_remove("API_AUTH_TOKEN")
            .env_remove("HRAFN_DESKTOP_SESSIONS")
            .env("HRAFN_DESKTOP_BACKGROUND", "1")
            .env("HRAFN_DESKTOP_STATE_DIR", root.join("state"));
        if name.starts_with("configured-") {
            cmd.env("HRAFN_DESKTOP_SESSIONS", trade.to_string());
        }
        if online {
            cmd.arg("--watch")
                .env("API_PORT", port.to_string())
                .env("API_AUTH_TOKEN", token.to_string());
        }
        let result = cmd
            .args(["--gpu", "--hidden"])
            .arg(root.join(name))
            .args(commands)
            .status()
            .unwrap();
        assert!(result.success(), "{name} failed");
        assert!(!worker.is_finished());
    };
    run(
        "organize",
        false,
        &[
            "key,cmd-k",
            "key,escape",
            "key,cmd-l",
            "commit,复盘草稿",
            "key,cmd-k",
            "commit,趋势",
            "key,enter",
            "nav,active,趋势讨论",
            "key,cmd-l",
            "commit,趋势草稿",
            "key,cmd-k",
            "commit,btc",
            "key,enter",
            "assert,draft,0,committed,复盘草稿",
            "key,cmd-k",
            "commit,趋势",
            "key,enter",
            "assert,draft,1,committed,趋势草稿",
            "stroke,cmd-d",
            "stroke,cmd-shift-p",
            "nav,rows,趋势讨论/BTC 复盘",
            "stroke,cmd-shift-r",
            "nav,focus,rename",
            "commit,趋势跟踪",
            "key,enter",
            "pointer-at,right,session-open-1",
            "wait,200",
            "shot,context",
            "stroke,up",
            "stroke,right",
            "stroke,down",
            "stroke,enter",
            "nav,focus,rename",
            "commit,波段",
            "key,enter",
            "button,session-favorites",
            "nav,rows,趋势跟踪",
            "shot,favorites",
        ],
    );
    run(
        "reopen",
        false,
        &[
            "nav,active,趋势跟踪",
            "nav,rows,趋势跟踪/BTC 复盘",
            "button,session-filter",
            "wait,200",
            "stroke,up",
            "stroke,enter",
            "nav,rows,趋势跟踪",
            "shot,group",
            "key,cmd-k",
            "commit,波段 讨论",
            "nav,rows,趋势跟踪",
            "key,enter",
            "stroke,cmd-d",
            "button,session-favorites",
            "nav,rows,",
        ],
    );
    run(
        "personal",
        true,
        &[
            "wait,1200",
            "nav,active,隔离复盘",
            "nav,status,2,true,false,1",
            "shot,status",
            "button,session-filter",
            "wait,200",
            "stroke,down",
            "stroke,down",
            "stroke,down",
            "stroke,down",
            "stroke,enter",
            "nav,rows,隔离复盘",
            "shot,unread",
            "button,session-filter",
            "wait,200",
            "stroke,down",
            "stroke,down",
            "stroke,down",
            "stroke,down",
            "stroke,down",
            "stroke,enter",
            "nav,rows,隔离复盘",
            "shot,running",
            "button,session-filter",
            "wait,200",
            "stroke,down",
            "stroke,enter",
            "key,cmd-k",
            "commit,个人助手",
            "nav,rows,主会话",
            "key,enter",
            "nav,active,主会话",
            "nav,title,主会话",
            "stroke,cmd-d",
            "stroke,cmd-shift-r",
            "commit,日常",
            "key,enter",
            "nav,active,日常",
            "key,cmd-l",
            "commit,待恢复的个人草稿",
            "nav,draft,待恢复的个人草稿",
            "shot,personal",
        ],
    );
    run(
        "restore-personal",
        true,
        &[
            "wait,1200",
            "nav,active,日常",
            "button,session-favorites",
            "nav,rows,日常",
            "shot,restored",
        ],
    );
    run(
        "configured-switch",
        true,
        &[
            "wait,1200",
            "nav,active,隔离复盘",
            "button,personal-session",
            "nav,active,日常",
        ],
    );
    run(
        "configured-reopen",
        true,
        &["wait,1200", "nav,active,日常", "shot,configured"],
    );
    replaced.store(true, Ordering::SeqCst);
    run(
        "replace-personal",
        true,
        &[
            "wait,1200",
            "nav,active,隔离复盘",
            "button,session-favorites",
            "nav,rows,",
            "button,session-favorites",
            "button,personal-session",
            "nav,active,主会话",
            "shot,replaced",
        ],
    );
    avatar_phase.store(1, Ordering::SeqCst);
    run(
        "avatar",
        true,
        &[
            "wait,1200",
            "nav,active,隔离复盘",
            "nav,status,3,false,false,1",
            "move,310,88",
            "shot,avatar-unread",
            "move,132,85",
            "shot,avatar-hover",
            "pointer-at,right,personal-session",
            "wait,250",
            "shot,avatar-menu",
            "stroke,down",
            "stroke,down",
            "stroke,right",
            "stroke,enter",
            "nav,active,以往的主会话",
            "nav,current-is-personal-main,false",
            "no-button,composer-send-enabled",
            "no-button,personal-session",
            "nav,rows,以往的主会话/归档会话 2/归档会话 1",
            "button,session-open-6",
            "nav,title,归档会话 1",
            "button,session-open-4",
            "nav,title,以往的主会话",
            "shot,avatar-archive",
            "pointer-at,right,session-open-4",
            "wait,250",
            "stroke,down",
            "stroke,enter",
            "nav,focus,rename",
            "stroke,escape",
            "nav,current-is-personal-main,false",
            "button,session-archive-list",
            "button,personal-session",
            "wait,500",
            "nav,active,日常",
            "nav,status,3,false,false,0",
            "shot,avatar-selected",
            "key,cmd-k",
            "commit,隔离复盘",
            "key,enter",
            "nav,active,隔离复盘",
            "key,cmd-k",
            "commit,Personal",
            "nav,rows,日常",
            "key,enter",
            "nav,active,日常",
            "stroke,cmd-[",
            "nav,active,隔离复盘",
        ],
    );
    avatar_phase.store(2, Ordering::SeqCst);
    run(
        "avatar-working",
        true,
        &[
            "wait,1200",
            "nav,active,隔离复盘",
            "nav,status,3,true,false,0",
            "shot,arc-first",
            "wait,160",
            "shot,arc-next",
            "reduce-motion,on",
            "shot,working-still",
            "button,personal-session",
            "nav,active,日常",
            "shot,selected-still",
        ],
    );
    avatar_phase.store(3, Ordering::SeqCst);
    run(
        "avatar-revoke",
        true,
        &[
            "wait,1200",
            "nav,active,日常",
            "button,refresh-navigation",
            "wait,550",
            "nav,active,隔离复盘",
            "nav,title,隔离复盘",
            "nav,title-at,3,会话不可用",
            "nav,title-at,4,会话不可用",
            "no-button,personal-session",
            "key,cmd-k",
            "commit,Personal",
            "nav,rows,",
            "key,escape",
            "button,session-archive-list",
            "nav,rows,",
            "shot,avatar-revoked",
            "button,sidebar-more",
            "wait,250",
            "stroke,up",
            "stroke,right",
            "stroke,enter",
            "nav,personal-settings,true",
            "no-button,personal-history-open-4",
            "no-button,personal-history-make-main-4",
            "stroke,escape",
            "nav,personal-settings,false",
        ],
    );
    avatar_phase.store(5, Ordering::SeqCst);
    let open_settings = [
        "button,sidebar-more",
        "wait,250",
        "stroke,up",
        "stroke,right",
        "stroke,enter",
        "nav,personal-settings,true",
    ];
    // Promote an archive directly from a trading chat, without opening it first.
    let mut promote = vec!["wait,1200", "nav,active,隔离复盘"];
    promote.extend(open_settings);
    promote.extend([
        "button,personal-history-make-main-4",
        "wait,650",
        "nav,current-is-personal-main,true",
        "nav,draft,待恢复的个人草稿",
        "has-button,personal-session",
    ]);
    run("personal-promote", true, &promote);
    assert_eq!(avatar_phase.load(Ordering::SeqCst), 6);
    run(
        "personal-promote-reopen",
        true,
        &[
            "wait,1200",
            "nav,active,日常",
            "nav,draft,待恢复的个人草稿",
            "key,cmd-k",
            "commit,隔离复盘",
            "key,enter",
            "nav,active,隔离复盘",
        ],
    );
    avatar_phase.store(5, Ordering::SeqCst);
    let mut restore = vec![
        "wait,1200",
        "nav,active,隔离复盘",
        "stroke,cmd-shift-backspace",
        "button,sidebar-more",
        "wait,250",
        "stroke,up",
        "stroke,up",
        "stroke,enter",
        "appearance,system,native,true",
        "stroke,escape",
        "appearance,system,native,false",
    ];
    restore.extend(open_settings);
    restore.extend([
        "no-button,personal-history-open-2",
        "no-button,personal-history-make-main-2",
        "button,personal-history-open-4",
        "nav,personal-settings,false",
        "nav,active,日常",
        "nav,current-is-personal-main,false",
        "wait,450",
        "nav,draft,待恢复的个人草稿",
        "no-button,composer-send-enabled",
    ]);
    restore.extend(open_settings);
    restore.extend([
        "button,personal-history-make-main-4",
        "wait,650",
        "nav,personal-settings,false",
        "nav,active,日常",
        "nav,current-is-personal-main,true",
        "nav,draft,待恢复的个人草稿",
        "has-button,composer-send-enabled",
    ]);
    run("personal-settings", true, &restore);
    assert_eq!(avatar_phase.load(Ordering::SeqCst), 6);
}
