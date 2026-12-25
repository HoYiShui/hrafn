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
"$window" ${gpu:+"$gpu"} "$output/flow" \
    click,92,178 click,92,132 down,700,350 drag,625,350 up,625,350 \
    click,745,110 down,780,342 drag,900,210 up,900,210 up,900,210 \
    assert,counts,0,1,1,0,0 shot,drawn click,569,730 \
    assert,counts,0,1,0,1,1 shot,sent \
    down,835,342 drag,835,375 up,835,375 down,820,250 drag,958,250 up,958,250 \
    assert,counts,0,1,0,1,1 shot,edited \
    click,320,674 mark,zhisun click,360,146 assert,snapshot,0,last shot,history \
    assert,draft,0,marked,zhisun key,enter assert,counts,0,1,0,1,1 \
    click,1050,32 assert,draft,0,marked,zhisun click,900,150 assert,snapshot,0,last \
    resize,912,624 assert,sidebar,0,true,chat assert,draft,0,marked,zhisun shot,narrow-chat \
    click,248,32 assert,sidebar,0,false,split assert,draft,0,marked,zhisun assert,snapshot,0,last shot,narrow-split \
    click,104,32 assert,sidebar,0,true,chat assert,draft,0,marked,zhisun \
    click,810,32 assert,draft,0,marked,zhisun shot,narrow-chart \
    commit,止损继续核对 click,355,110 assert,snapshot,0,current \
    click,90,180 click,320,513 commit,另一会话的草稿 assert,draft,1,committed,另一会话的草稿 \
    click,90,132 assert,draft,0,committed,止损继续核对 \
    resize,1184,784 assert,draft,0,committed,止损继续核对 shot,wide-again
"$window" ${gpu:+"$gpu"} "$output/sidebar" \
    click,830,112 click,248,32 assert,sidebar,0,false,split \
    down,760,367 drag,1040,219 up,1040,219 assert,counts,0,1,1,0,0 shot,wide-mark \
    click,104,32 assert,sidebar,0,true,split assert,counts,0,1,1,0,0
"$window" ${gpu:+"$gpu"} "$output/drawings" \
    click,822,110 down,780,342 drag,890,215 up,890,215 \
    click,875,110 down,940,315 drag,1040,453 up,1040,453 \
    assert,counts,0,2,2,0,0 click,643,730 assert,counts,0,2,0,1,2 shot,two-attachments
"$window" ${gpu:+"$gpu"} "$output/scroll" \
    seed-history scroll,400,260,600 assert,scroll,0,save \
    click,360,146 assert,snapshot,0,fixture assert,scroll,0,same \
    down,700,350 drag,625,350 up,625,350 assert,scroll,0,same \
    click,1050,32 assert,sidebar,0,true,chat assert,scroll,0,same \
    click,900,150 assert,sidebar,0,true,split assert,snapshot,0,fixture assert,scroll,0,same \
    resize,912,624 assert,scroll,0,same click,810,32 click,744,32 \
    assert,scroll,0,same resize,1184,784 assert,scroll,0,same scroll,400,260,320 shot,long
