#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
unset API_AUTH_TOKEN HRAFN_DESKTOP_SESSIONS
export HRAFN_DESKTOP_BACKGROUND=1
window=${HRAFN_REPLAY_WINDOW:-target/debug/examples/window}
gpu=
if [[ ${1:-} == --gpu ]]; then
    gpu=--gpu
    shift
fi
if (( $# > 1 )); then
    printf 'Usage: %s [--gpu] [output-directory]\n' "$0" >&2
    exit 2
fi
if (( $# == 1 )); then
    output=$1
    mkdir -p "$output"
else
    output=$(mktemp -d "$PWD/target/workspace.XXXXXX")
fi
if [[ -z ${HRAFN_DESKTOP_STATE_DIR+x} ]]; then
    HRAFN_DESKTOP_STATE_DIR=$(mktemp -d "$(cd "$output" && pwd -P)/state.XXXXXX")
    export HRAFN_DESKTOP_STATE_DIR
fi
: "${HRAFN_DESKTOP_STATE_DIR:?workspace replay requires a nonempty state directory}"
printf 'Workspace samples in %s\n' "$output"

# Use native GPUI pointer events for the divider, chart, and composer.
horizontal='button,水平线 · 单击标出支撑或阻力'
long='button,多头风险收益 · 从入场向上拖到目标'
short='button,空头风险收益 · 从入场向下拖到目标'
review=核对支撑线与多空计划
# Focused BTC viewport maps y=697..149.5 to 93014.2142857..98192.0714286.
# Project the original expected prices onto that axis for both gestures.
levels=horizontal:96131/long:96333:96888:96056/short:96735:96255:96975
# Reopening properties after Escape checks that the first Escape closed the
# editor and kept the drawing selected. Check workspace focus on re-entry.
"$window" ${gpu:+"$gpu"} "$output/focus" \
    assert,layout,0,480 shot,initial \
    down,700,350 drag,650,350 up,650,350 assert,layout,0,530 \
    click,325,705 commit,"$review" assert,draft,0,committed,"$review" \
    pointer-at,move,hide-chat button,hide-chat assert,layout,0,hidden-chat assert,hidden-draft,0,committed,"$review" shot,hidden-chat \
    unhandled-key,enter assert,counts,0,0,0,0,0 assert,hidden-draft,0,committed,"$review" \
    button,show-chat assert,layout,0,530 assert,draft,0,committed,"$review" \
    button,focus-chart assert,layout,0,focused assert,hidden-draft,0,committed,"$review" shot,focused \
    "$horizontal" click,885,367.435 assert,counts,0,1,1,0,0 \
    "$long" down,770,346.076 drag,852,287.391 up,852,287.391 assert,counts,0,2,2,0,0 \
    "$short" down,860,303.569 drag,930,354.323 up,930,354.323 \
    assert,counts,0,3,3,0,0 shot,drawn assert,discussion,0,draft,"$levels" \
    key,enter assert,counts,0,3,3,0,0 shot,precise-properties \
    key,escape key,enter key,escape \
    "$long" down,770,346.076 drag,852,287.391 up,852,287.391 assert,counts,0,3,3,0,0 \
    "$short" down,860,303.569 drag,930,354.323 up,930,354.323 \
    assert,counts,0,3,3,0,0 assert,discussion,0,draft,"$levels" \
    button,restore-layout assert,layout,0,530 assert,draft,0,committed,"$review" shot,restored \
    button,focus-chart assert,layout,0,focused assert,hidden-draft,0,committed,"$review" \
    button,discuss-drawings \
    assert,layout,0,530 assert,draft,0,committed,"$review" assert,counts,0,3,3,0,0 shot,returned-to-chat \
    button,send assert,counts,0,3,0,1,3 assert,discussion,0,sent,"$review" shot,sent \
    button,snapshot-0 assert,snapshot,0,last:0 shot,horizontal-snapshot \
    button,snapshot-1 assert,snapshot,0,last:1 shot,long-snapshot \
    button,snapshot-2 assert,snapshot,0,last:2 shot,short-snapshot \
    button,session-open-1 assert,counts,1,0,0,0,0 assert,snapshot,1,current \
    click,325,705 assert,draft,1,committed, shot,other-session \
    button,session-open-0 assert,counts,0,3,0,1,3 assert,snapshot,0,last:2 assert,draft,0,committed, \
    button,restore assert,snapshot,0,current assert,layout,0,530

"$window" ${gpu:+"$gpu"} "$output/flow" \
    button,session-open-1 assert,counts,1,0,0,0,0 button,session-open-0 assert,counts,0,0,0,0,0 \
    down,700,350 drag,625,350 up,625,350 \
    "$long" down,780,342 drag,900,210 up,900,210 up,900,210 \
    assert,counts,0,1,1,0,0 shot,drawn button,send \
    assert,counts,0,1,0,1,1 shot,sent \
    down,835,342 drag,835,375 up,835,375 down,820,250 drag,958,250 up,958,250 \
    assert,counts,0,1,0,1,1 shot,edited \
    click,320,705 mark,zhisun button,snapshot-0 assert,snapshot,0,last shot,history \
    assert,draft,0,marked,zhisun key,enter assert,counts,0,1,0,1,1 \
    shot,ime-after-enter assert,draft,0,marked,zhisun \
    button,toggle-chart assert,draft,0,marked,zhisun button,snapshot-0 assert,snapshot,0,last \
    resize,912,624 wait,380 assert,sidebar,0,false,split assert,draft,0,marked,zhisun shot,auto-split \
    move,300,350 no-button,title-favorite no-button,title-pin no-button,title-history \
    button,hide-chat no-button,show-chat assert,draft,0,marked,zhisun \
    button,toggle-sidebar wait,380 assert,sidebar,0,true,chat assert,draft,0,marked,zhisun shot,narrow-chat \
    no-button,hide-chat has-button,title-favorite has-button,title-pin no-button,title-history \
    button,toggle-sidebar wait,380 assert,sidebar,0,false,split assert,draft,0,marked,zhisun assert,snapshot,0,last shot,narrow-split \
    button,toggle-sidebar wait,380 assert,sidebar,0,true,chat assert,draft,0,marked,zhisun \
    button,dock-chart assert,sidebar,0,true,chart assert,draft,0,marked,zhisun shot,narrow-chart \
    commit,止损继续核对 button,restore assert,snapshot,0,current \
    button,session-open-1 click,320,545 commit,另一会话的草稿 assert,draft,1,committed,另一会话的草稿 \
    button,session-open-0 assert,draft,0,committed,止损继续核对 \
    resize,1184,784 assert,draft,0,committed,止损继续核对 shot,wide-again
"$window" ${gpu:+"$gpu"} "$output/sidebar" \
    "$long" button,toggle-sidebar wait,380 assert,sidebar,0,false,split \
    down,790,367 drag,1040,219 up,1040,219 assert,counts,0,1,1,0,0 shot,wide-mark \
    button,toggle-sidebar wait,380 assert,sidebar,0,true,split assert,counts,0,1,1,0,0
"$window" ${gpu:+"$gpu"} "$output/drawings" \
    "$long" down,780,342 drag,890,215 up,890,215 \
    "$short" down,940,315 drag,1040,453 up,1040,453 \
    assert,counts,0,2,2,0,0 button,send assert,counts,0,2,0,1,2 shot,two-attachments
"$window" ${gpu:+"$gpu"} "$output/scroll" \
    seed-history scroll,400,260,320 assert,scroll,0,save \
    button,snapshot-128 assert,snapshot,0,fixture assert,scroll,0,same \
    down,700,350 drag,625,350 up,625,350 assert,scroll,0,same \
    button,toggle-chart assert,sidebar,0,true,chat assert,scroll,0,same \
    button,snapshot-128 assert,sidebar,0,true,split assert,snapshot,0,fixture assert,scroll,0,same \
    resize,912,624 wait,380 assert,sidebar,0,false,split assert,scroll,0,same \
    button,toggle-sidebar wait,380 assert,sidebar,0,true,chat assert,scroll,0,same \
    button,dock-chart assert,sidebar,0,true,chart button,show-chat assert,sidebar,0,true,chat \
    assert,scroll,0,same resize,1184,784 assert,scroll,0,same scroll,400,260,320 shot,long
