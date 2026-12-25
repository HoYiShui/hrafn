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
printf 'Workspace samples in %s\n' "$output"

# Use native GPUI pointer events for the divider, drawing rail, chart, and composer.
review=核对支撑线与多空计划
levels=horizontal:96131/long:96333:96888:96056/short:96735:96255:96975
"$window" ${gpu:+"$gpu"} "$output/focus" \
    assert,layout,0,480 shot,initial \
    down,700,350 drag,650,350 up,650,350 assert,layout,0,530 \
    click,325,676 commit,"$review" assert,draft,0,committed,"$review" \
    click,994,32 assert,layout,0,hidden-chat assert,hidden-draft,0,committed,"$review" shot,hidden-chat \
    unhandled-key,enter assert,counts,0,0,0,0,0 assert,hidden-draft,0,committed,"$review" \
    click,991,32 assert,layout,0,530 assert,draft,0,committed,"$review" \
    click,1056,32 assert,layout,0,focused assert,hidden-draft,0,committed,"$review" shot,focused \
    click,36,159 click,885,365 assert,counts,0,1,1,0,0 \
    click,36,278 down,770,340 drag,852,286 up,852,286 assert,counts,0,2,2,0,0 \
    click,36,312 down,860,302 drag,930,352 up,930,352 \
    assert,counts,0,3,3,0,0 shot,drawn assert,discussion,0,draft,"$levels" \
    unhandled-key,enter assert,counts,0,3,3,0,0 assert,hidden-draft,0,committed,"$review" \
    click,36,278 down,770,340 drag,852,286 up,852,286 assert,counts,0,3,3,0,0 \
    click,36,312 down,860,302 drag,930,352 up,930,352 \
    assert,counts,0,3,3,0,0 assert,discussion,0,draft,"$levels" \
    click,1116,32 assert,layout,0,530 assert,draft,0,committed,"$review" shot,restored \
    click,1056,32 assert,layout,0,focused click,1115,741 \
    assert,layout,0,530 assert,draft,0,committed,"$review" assert,counts,0,3,3,0,0 shot,returned-to-chat \
    click,592,735 assert,counts,0,3,0,1,3 assert,discussion,0,sent,"$review" shot,sent \
    click,410,150 assert,snapshot,0,last:0 shot,horizontal-snapshot \
    click,410,190 assert,snapshot,0,last:1 shot,long-snapshot \
    click,410,230 assert,snapshot,0,last:2 shot,short-snapshot \
    click,90,160 assert,counts,1,0,0,0,0 assert,snapshot,1,current \
    click,325,676 assert,draft,1,committed, shot,other-session \
    click,90,116 assert,counts,0,3,0,1,3 assert,snapshot,0,last:2 assert,draft,0,committed, \
    click,1115,82 assert,snapshot,0,current assert,layout,0,530

"$window" ${gpu:+"$gpu"} "$output/flow" \
    click,92,178 click,92,132 down,700,350 drag,625,350 up,625,350 \
    click,668,278 down,780,342 drag,900,210 up,900,210 up,900,210 \
    assert,counts,0,1,1,0,0 shot,drawn click,569,730 \
    assert,counts,0,1,0,1,1 shot,sent \
    down,835,342 drag,835,375 up,835,375 down,820,250 drag,958,250 up,958,250 \
    assert,counts,0,1,0,1,1 shot,edited \
    click,320,674 mark,zhisun click,360,146 assert,snapshot,0,last shot,history \
    assert,draft,0,marked,zhisun key,enter assert,counts,0,1,0,1,1 \
    click,946,32 assert,draft,0,marked,zhisun click,900,150 assert,snapshot,0,last \
    resize,912,624 assert,sidebar,0,true,chat assert,draft,0,marked,zhisun shot,narrow-chat \
    click,248,32 assert,sidebar,0,false,split assert,draft,0,marked,zhisun assert,snapshot,0,last shot,narrow-split \
    click,104,32 assert,sidebar,0,true,chat assert,draft,0,marked,zhisun \
    click,662,32 assert,sidebar,0,true,chart assert,draft,0,marked,zhisun shot,narrow-chart \
    commit,止损继续核对 click,845,80 assert,snapshot,0,current \
    click,90,180 click,320,513 commit,另一会话的草稿 assert,draft,1,committed,另一会话的草稿 \
    click,90,132 assert,draft,0,committed,止损继续核对 \
    resize,1184,784 assert,draft,0,committed,止损继续核对 shot,wide-again
"$window" ${gpu:+"$gpu"} "$output/sidebar" \
    click,740,278 click,248,32 assert,sidebar,0,false,split \
    down,790,367 drag,1040,219 up,1040,219 assert,counts,0,1,1,0,0 shot,wide-mark \
    click,104,32 assert,sidebar,0,true,split assert,counts,0,1,1,0,0
"$window" ${gpu:+"$gpu"} "$output/drawings" \
    click,740,278 down,780,342 drag,890,215 up,890,215 \
    click,740,312 down,940,315 drag,1040,453 up,1040,453 \
    assert,counts,0,2,2,0,0 click,643,730 assert,counts,0,2,0,1,2 shot,two-attachments
"$window" ${gpu:+"$gpu"} "$output/scroll" \
    seed-history scroll,400,260,600 assert,scroll,0,save \
    click,400,510 assert,snapshot,0,fixture assert,scroll,0,same \
    down,700,350 drag,625,350 up,625,350 assert,scroll,0,same \
    click,946,32 assert,sidebar,0,true,chat assert,scroll,0,same \
    click,900,342 assert,sidebar,0,true,split assert,snapshot,0,fixture assert,scroll,0,same \
    resize,912,624 assert,scroll,0,same \
    click,662,32 assert,sidebar,0,true,chart click,612,32 assert,sidebar,0,true,chat \
    assert,scroll,0,same resize,1184,784 assert,scroll,0,same scroll,400,260,320 shot,long
