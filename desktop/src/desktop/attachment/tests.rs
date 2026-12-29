use super::{Attachment, TRUNCATED, build_request, excerpt, extract};
use serde_json::json;
use std::fs;
use uuid::Uuid;

#[test]
fn confirmation_applies_only_to_visible_text() {
    let lines = format!("\n│ 第 1 行 · {}", "📈".repeat(3000));
    let name = "研报.csv";
    let preview = excerpt(name, &lines, "讨论").unwrap();
    assert!(preview.ends_with(TRUNCATED));
    let attachment = Attachment::Preview {
        name: name.into(),
        lines,
        confirmed: Some(preview.clone()),
        full: None,
        show_full: false,
    };
    let mut changed = "讨论📈".to_owned();
    assert!(!attachment.append_confirmed(&mut changed));
    assert_eq!(changed, "讨论📈");
    let mut text = "讨论".to_owned();
    assert!(attachment.append_confirmed(&mut text));
    assert_eq!(text, format!("讨论\n\n{preview}"));
    assert!((4095..=4096).contains(&text.encode_utf16().count()));
    assert_eq!(
        build_request(&text, None, None, None).unwrap(),
        json!({"text":text})
    );
}

#[test]
fn exact_limit_includes_filename_and_separators() {
    let name = "表.csv";
    let lines = "\n│ 第 1 行 · 📈";
    let preview = excerpt(name, lines, "").unwrap();
    let mut text = "a".repeat(4096 - 2 - preview.encode_utf16().count());
    assert_eq!(excerpt(name, lines, &text), Some(preview.clone()));
    assert!(excerpt(name, lines, &format!("{text}a")).is_none());
    let attachment = Attachment::Preview {
        name: name.into(),
        lines: lines.into(),
        confirmed: Some(preview.clone()),
        full: None,
        show_full: false,
    };
    assert!(attachment.append_confirmed(&mut text));
    assert_eq!(text.encode_utf16().count(), 4096);
    assert!(build_request(&text, None, None, None).is_ok());
    text.push('a');
    assert!(build_request(&text, None, None, None).is_err());
    text.clear();
    assert!(attachment.append_confirmed(&mut text));
    assert_eq!(text, preview);
}

#[test]
fn invalid_files_do_not_supply_context() {
    let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::create_dir(&root).unwrap();
    for (name, bytes) in [
        ("empty.csv", b"  \n".as_slice()),
        ("nul.csv", b"a\0b"),
        ("broken.csv", b"\xff"),
        ("list.png", b"/tmp/other.png"),
        ("other.bin", b"file"),
    ] {
        let path = root.join(name);
        fs::write(&path, bytes).unwrap();
        assert!(extract::extract(&path, || true).is_err(), "{name}");
    }
    fs::remove_dir_all(root).unwrap();
    for state in [
        Attachment::Reading(Default::default()),
        Attachment::Failed("error".into()),
        Attachment::Preview {
            name: "a.csv".into(),
            lines: "data".into(),
            confirmed: None,
            full: None,
            show_full: false,
        },
    ] {
        assert!(!state.can_send("问题"));
    }
}

#[test]
fn full_text_preserves_physical_lines_and_checks_the_entire_file() {
    let path = std::path::Path::new("表.csv");
    let text = "\u{feff}a\r\n\r\nb\rc\r";
    assert_eq!(
        super::lines(text).collect::<Vec<_>>(),
        ["\u{feff}a", "", "b", "c"]
    );
    assert_eq!(
        super::validate_text(path, text.as_bytes().to_vec()).unwrap(),
        text
    );
    let mut bytes = "📈".repeat(1024).into_bytes();
    assert!(super::validate_text(path, bytes.clone()).is_ok());
    bytes.push(b'x');
    assert!(super::validate_text(path, bytes).is_err());
    for tail in [0, 255] {
        let mut bytes = "first\n".repeat(1000).into_bytes();
        bytes.push(tail);
        assert!(super::validate_text(path, bytes).is_err());
    }
}

#[test]
fn full_text_budget_counts_json_escaping_and_question_bytes() {
    let request = |body: &str| super::build_full_request("表.csv", body, "问题📈", None);
    let mut body = "\"\\\r\n".repeat(4080);
    body.push_str(&"x".repeat(32768 - request(&body).unwrap().len()));
    let encoded = request(&body).unwrap();
    assert_eq!(encoded.len(), 32768);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&encoded).unwrap(),
        json!({"text":"问题📈","attachment":{"name":"表.csv","body":body}})
    );
    let reference = crate::api::DialogueReference {
        event_ref: Uuid::new_v4(),
        part: crate::api::DialoguePart::Reply,
    };
    let quoted = super::build_full_request("表.csv", "42", "问题📈", Some(reference)).unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&quoted).unwrap(),
        json!({"text":"问题📈","attachment":{"name":"表.csv","body":"42"},"reply_to":reference})
    );
    assert!(super::build_full_request("表.csv", &body, "问题📈", Some(reference)).is_err());
    body.push('x');
    assert!(request(&body).is_err());
}
