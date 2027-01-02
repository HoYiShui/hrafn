//! Replay recorded host events through the same serial client as Swift.
#[path = "support/render.rs"]
mod render;
use hrafn_client::bridge::Client;
use serde_json::{Value, json};
use std::{env, fs, io::Write, path::PathBuf};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = env::args_os().skip(1);
    let file = PathBuf::from(
        args.next()
            .ok_or("expected scenario.json and output directory")?,
    );
    let dir = PathBuf::from(args.next().ok_or("missing output directory")?);
    let scenario: Value = serde_json::from_slice(&fs::read(&file)?)?;
    fs::create_dir_all(&dir)?;
    let mut trace = fs::File::create_new(dir.join("trace.jsonl"))?;
    let mut draft = hrafn_client::conversation::submission::Draft::<Value, Value>::default();
    let mut client = Client::default();
    let mut effects = Vec::<Value>::new();
    let mut posts = 0;
    for (i, step) in scenario["steps"]
        .as_array()
        .ok_or("missing steps")?
        .iter()
        .enumerate()
    {
        let mut event = step["event"].clone();
        if let Some(index) = step["reply_to"].as_u64() {
            let effect = effects
                .get(index as usize)
                .ok_or_else(|| format!("step {i}: missing effect {index}"))?;
            event = json!({"type":"workspace_response","sequence":effect["sequence"],"request_id":effect["request_id"],"status":step["status"],"body":step["body"].to_string()});
        }
        if event["type"] == "workspace_open" {
            event["path"] = json!(":memory:");
        }
        if let Some(page) = step["page_file"].as_str() {
            event["page"] = serde_json::from_slice(&fs::read(file.parent().unwrap().join(page))?)?;
        }
        if event["frame"] == "current" {
            event["frame"] = json!(client.chart().version);
        }
        if event["type"] == "layout" && event.get("start_ms").is_none() {
            let layout = client.chart().layout.ok_or("missing viewport")?;
            event["start_ms"] = json!(layout.start_ms);
            event["end_ms"] = json!(layout.end_ms);
        }
        let result = client
            .event(&serde_json::to_vec(&event)?)
            .unwrap_or_else(|e| json!({"error":e}));
        if result["effect"].is_object() {
            let effect = &result["effect"];
            posts += usize::from(effect["method"] == "POST");
            effects.push(effect.clone());
        }
        let chart = client.chart();
        let overlay = chart
            .commands
            .iter()
            .filter(|c| c.layer >= 2)
            .collect::<Vec<_>>();
        if let Some(d) = step.get("draft") {
            if result["view"]["access"] != "authorized" {
                return Err(format!("step {i}: draft requires authorization").into());
            }
            draft = serde_json::from_value(d.clone())?;
        }
        if result["view"]["access"] == "denied" {
            draft.clear_references_on_revocation();
        }
        let mut report = json!({"draft":draft,"has_reply":draft.reply_to.is_some(),"step":i,"event":event,"result":result,"frame":chart.version,"commands":chart.commands,"selection":chart.selection(),"overlay":overlay,"effects":effects.len(),"posts":posts});
        // Dispatch real IDs, then alias only transport UUIDs for comparison.
        if result["effect"].is_object() {
            report["result"]["effect"]["request_id"] =
                json!(format!("request-{}", effects.len() - 1));
        }
        if let Some(index) = step["reply_to"].as_u64() {
            report["event"]["request_id"] = json!(format!("request-{index}"));
        }
        writeln!(trace, "{report}")?;
        if let Some(name) = step["png"].as_str() {
            if !name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            {
                return Err("invalid png name".into());
            }
            let scale = scenario["scale"].as_f64().unwrap_or(1.) as f32;
            let image = render::render(
                chart.layout.ok_or("missing layout")?,
                &chart.commands,
                scenario["background"].as_u64().unwrap_or(0xffffffff) as u32,
                scale,
            );
            image.save_png(dir.join(format!("{name}.png")))?;
        }
        println!(
            "step {i} {} frame={} overlays={} effects={} posts={} error={}",
            event["type"],
            chart.version,
            overlay.len(),
            effects.len(),
            posts,
            result["error"]
        );
        if result["error"] != step["error"] {
            return Err(format!("step {i}: unexpected result {}", result["error"]).into());
        }
        if let Some(checks) = step["expect"].as_object() {
            for (path, expected) in checks {
                // Only screen coordinates tolerate f32 layout rounding. Prices and times stay exact.
                let coordinate = path.starts_with("/overlay/")
                    && matches!(path.rsplit('/').next(), Some("x1" | "y1" | "x2" | "y2"));
                if coordinate
                    && report
                        .pointer(path)
                        .and_then(Value::as_f64)
                        .zip(expected.as_f64())
                        .is_some_and(|(a, b)| (a - b).abs() <= 0.0001)
                {
                    continue;
                }
                if report.pointer(path) != Some(expected) {
                    return Err(format!(
                        "step {i} {path}: {:?} expected {expected}",
                        report.pointer(path)
                    )
                    .into());
                }
            }
        }
    }
    Ok(())
}
