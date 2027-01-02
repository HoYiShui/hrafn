#!/bin/bash
set -euo pipefail

output=${1:?new output directory required}
runs=${2:-1}
base=38b97fd
if [[ ! $runs =~ ^[1-9][0-9]*$ ]]; then
    exit 2
fi
mkdir "$output"
output=$(cd "$output" && pwd)
desktop=$(cd "$(dirname "$0")/.." && pwd)
repo=$(git -C "$desktop" rev-parse --show-toplevel)
mkdir -p "$desktop/target"
fixture=$(mktemp -d "$desktop/target/d02-base.XXXXXX")
trap 'rm -rf "$fixture"' EXIT

git -C "$repo" archive "$base" desktop | tar -x -C "$fixture"
cp "$desktop/src/"{launch,window,window_replay}.rs "$fixture/desktop/src/"
# Both versions use the same example driver, paint probe, and offline fixture.
patch -s -d "$fixture" -p1 <<'PATCH'
--- a/desktop/Cargo.toml
+++ b/desktop/Cargo.toml
@@ -18,3 +18,6 @@
+[features]
+progress-replay = []
+
 [[example]]
-name = "window"
+name = "window-baseline"
 path = "src/window.rs"
--- a/desktop/src/desktop.rs
+++ b/desktop/src/desktop.rs
@@ -315,6 +315,8 @@
     }
 }
-
+
+window_replay_fixture!(Desktop, Message, Status);
+
 #[cfg(test)]
 mod tests {
     use super::build_request;
--- a/desktop/src/chart/plot.rs
+++ b/desktop/src/chart/plot.rs
@@ -341,6 +341,9 @@
             }
         }
         layer = layer.child(content);
-        root.child(layer)
+        window_plot_probe!(root.child(layer), self.bounds, self.history, self.history.is_none_or(|mark| {
+            a.contains((a.time.at(mark.start_ms as f64), a.price.at(mark.stop_loss as f64)))
+                && a.contains((a.time.at(mark.end_ms as f64), a.price.at(mark.take_profit as f64)))
+        }))
     }
 }
PATCH

(
    cd "$fixture/desktop"
    cargo build --locked -j 2 --example window-baseline --target-dir "$desktop/target"
)
cp "$desktop/target/debug/examples/window-baseline" "$fixture/window-baseline"
(
    cd "$desktop"
    cargo build --locked -j 2 --example window --target-dir "$desktop/target"
)
for ((i=1; i<=runs; i++)); do
    env -u API_AUTH_TOKEN -u HRAFN_DESKTOP_SESSIONS HRAFN_DESKTOP_BACKGROUND=1 \
        "$fixture/window-baseline" "$output/baseline-$i" bench,baseline
    env -u API_AUTH_TOKEN -u HRAFN_DESKTOP_SESSIONS HRAFN_DESKTOP_BACKGROUND=1 \
        "$desktop/target/debug/examples/window" "$output/split-$i" bench,split
done
