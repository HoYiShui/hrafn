#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
unset API_AUTH_TOKEN HRAFN_DESKTOP_SESSIONS
export HRAFN_DESKTOP_BACKGROUND=1
window=${HRAFN_REPLAY_WINDOW:-target/debug/examples/window}
out=${1:-$(mktemp -d "$PWD/target/composer.XXXXXX")}
mkdir -p "$out"
export HRAFN_DESKTOP_STATE_DIR="$out/local-state"
printf 'Editor frames in %s\n' "$out"
first='复盘入场的理由'
two=$'复盘入场的理由\n如果跌破支撑，怎么调整？'
"$window" --gpu --hidden "$out/long-form" \
    move,999,400 wait,200 assert,editor,0,compact,55,56 shot,idle \
    move,370,693 wait,200 shot,hover button,composer-expand wait,250 \
    assert,editor,0,expanded,440,540 nav,focus,composer shot,expanded \
    "commit,$first" key,enter 'commit,如果跌破支撑，怎么调整？' \
    "assert,draft,0,committed,$two" assert,counts,0,0,0,0,0 shot,two-lines \
    button,session-open-1 wait,250 assert,editor,1,compact,55,56 \
    button,session-open-0 wait,250 assert,editor,0,expanded,440,540 \
    key,cmd-l "assert,draft,0,committed,$two" key,escape wait,250 \
    assert,editor,0,compact,55,56 "assert,draft,0,committed,$two" shot,collapsed \
    move,350,697 button,composer-expand resize,912,624 wait,430 \
    assert,editor,0,expanded,382,399 "assert,draft,0,committed,$two" shot,narrow \
    stroke,cmd-enter wait,280 assert,counts,0,0,0,1,0 assert,editor,0,compact,55,56 \
    assert,draft,0,committed, shot,sent
"$window" --gpu --hidden "$out/ime" \
    key,cmd-l move,390,702 button,composer-expand wait,280 mark,zhisun \
    key,enter stroke,cmd-enter assert,draft,0,marked,zhisun assert,counts,0,0,0,0,0 \
    shot,marked commit,止损 key,escape wait,280 assert,draft,0,committed,止损 \
    key,shift-enter commit,复核 $'assert,draft,0,committed,止损\n复核' \
    assert,counts,0,0,0,0,0 key,enter assert,counts,0,0,0,1,0 shot,compact-sent
"$window" --gpu --hidden "$out/resize" \
    key,cmd-l commit,调整后继续写 down,465,680 drag,465,370 up,465,370 \
    assert,editor,0,compact,55,56 assert,draft,0,committed,调整后继续写 \
    pointer-at,down,composer-grip drag-by,0,-310 up-by,0,0 wait,260 \
    assert,editor,0,compact,280,280 assert,draft,0,committed,调整后继续写 shot,manual commit,7 wait,230 \
    assert,editor,0,compact,280,280 assert,draft,0,committed,调整后继续写7 shot,manual-edited \
    key,backspace wait,230 \
    assert,editor,0,compact,280,280 assert,draft,0,committed,调整后继续写 shot,manual-deleted \
    button,session-open-1 wait,250 assert,editor,1,compact,55,56 \
    button,session-open-0 wait,250 assert,editor,0,compact,280,280 \
    key,cmd-l assert,draft,0,committed,调整后继续写 \
    resize,912,624 wait,430 assert,editor,0,compact,280,280 \
    resize,1184,784 wait,430 assert,editor,0,compact,280,280 \
    button,send assert,counts,0,0,0,1,0 assert,editor,0,compact,55,56 \
    assert,draft,0,committed, shot,manual-sent \
    $'commit,一\n二\n三\n四\n五\n六\n七\n八\n九\n十\n十一\n十二' wait,260 \
    assert,editor,0,compact,105,105 move,905,500 shot,overflow \
    button,composer-expand wait,250 assert,editor,0,expanded,440,540 shot,whole \
    button,composer-expand wait,250 assert,editor,0,compact,105,105 \
    button,send assert,counts,0,0,0,2,0 assert,draft,0,committed, shot,submitted
"$window" --gpu --hidden "$out/lists" \
    key,cmd-l 'commit,9. 入场条件' key,shift-enter $'assert,draft,0,committed,9. 入场条件\n10. ' \
    commit,检验 button,composer-expand wait,250 key,enter $'assert,draft,0,committed,9. 入场条件\n10. 检验\n11. ' \
    key,enter $'assert,draft,0,committed,9. 入场条件\n10. 检验\n' 'commit,- [x] 查收盘' key,enter \
    $'assert,draft,0,committed,9. 入场条件\n10. 检验\n- [x] 查收盘\n- [ ] ' assert,counts,0,0,0,0,0 shot,task-list
"$window" --gpu --hidden "$out/drops" \
    key,cmd-l key,cmd-a commit,只预览 move,465,642 "file-enter,405,680,$PWD/README.md,$PWD/Cargo.toml" drag,410,698 wait,150 shot,dragging file-drop,410,698 wait,350 \
    no-button,attachment-confirm shot,too-many button,attachment-remove \
    "file-enter,405,680,$PWD/README.md" drag,410,698 wait,150 file-drop,410,698 wait,650 shot,preview \
    key,cmd-l key,enter assert,counts,0,0,0,0,0 assert,draft,0,committed,只预览 \
    assert,preview,0,README.md "file-enter,405,680,$PWD/Cargo.toml" drag,410,698 wait,150 file-drop,410,698 wait,450 \
    assert,preview,0,README.md shot,preserved button,attachment-confirm shot,confirmed button,attachment-remove assert,draft,0,committed,只预览
HRAFN_DESKTOP_STATE_DIR="$out/turn-state" "$window" --gpu --hidden "$out/turns" \
    key,cmd-l commit,交易计划 key,enter commit,第一轮风险 key,enter commit,盈亏比 key,enter \
    commit,检查今日价格走势 key,enter commit,五轮 key,enter no-button,turn-0 \
    commit,第六轮 key,enter wait,200 shot,rail button,turn-0 wait,250 assert,turn,0,0 shot,first \
    button,turn-5 wait,250 assert,turn,0,5 shot,last button,follow-reply wait,160 no-button,follow-reply \
    button,workspace-more wait,250 button,question-history key,down key,down shot,keyboard key,enter wait,200 \
    assert,turn,0,3 no-button,close-history shot,from-history \
    key,cmd-l button,workspace-more wait,250 button,question-history stroke,end shot,end key,enter wait,200 assert,turn,0,0 \
    key,cmd-l button,workspace-more wait,250 button,question-history stroke,home shot,home key,enter wait,200 assert,turn,0,5 \
    key,cmd-l button,workspace-more wait,250 button,question-history key,escape \
    no-button,close-history commit,继续写 assert,draft,0,committed,继续写 \
    key,up assert,draft,0,committed,继续写 key,cmd-a stroke,backspace \
    key,up assert,draft,0,committed,第六轮 key,up assert,draft,0,committed,五轮 \
    key,down assert,draft,0,committed,第六轮 key,down assert,draft,0,committed, \
    key,up commit,改 key,down assert,draft,0,committed,第六轮改 assert,counts,0,0,0,6,0 shot,edited
if [[ $# -ge 2 ]]; then
    long_draft=$(<"$2")
    HRAFN_DESKTOP_STATE_DIR="$out/reference-state" "$window" --gpu --hidden "$out/reference-draft" \
        key,cmd-l "commit,$long_draft" stroke,cmd-up \
        assert,editor,0,compact,105,105 assert,editor-content,0,head shot,long-start \
        scroll,465,690,-1200 assert,editor-content,0,tail shot,long-scrolled \
        scroll,465,690,1200 assert,editor-content,0,head \
        pointer-at,down,composer-grip drag-by,0,-4 assert,editor,0,compact,64,64 \
        drag-by,0,-16 assert,editor,0,compact,64,64 \
        drag-by,0,-10 assert,editor,0,compact,74,74 \
        drag-by,0,-30 assert,editor,0,compact,104,104 shot,long-drag-60 \
        drag-by,0,-90 assert,editor,0,compact,194,194 shot,long-drag-150 \
        drag-by,0,-160 assert,editor,0,compact,280,280 shot,long-drag-310 \
        drag-by,0,20 assert,editor,0,compact,280,280 \
        drag-by,0,140 assert,editor,0,compact,194,194 \
        drag-by,0,162 assert,editor,0,compact,64,64 \
        drag-by,0,-322 up-by,0,0 assert,editor,0,compact,280,280 \
        pointer-at,down,composer-grip drag-by,0,5 assert,editor,0,compact,275,275 \
        drag-by,0,243 assert,editor,0,compact,64,64 \
        drag-by,0,-98 assert,editor,0,compact,130,130 \
        drag-by,0,-150 up-by,0,0 assert,editor,0,compact,280,280 \
        "assert,draft,0,committed,$long_draft" \
        stroke,cmd-down commit,7 "assert,draft,0,committed,${long_draft}7" \
        key,backspace "assert,draft,0,committed,$long_draft" assert,editor,0,compact,280,280 \
        button,session-open-1 assert,editor,1,compact,55,56 \
        button,session-open-0 assert,editor,0,compact,280,280 \
        button,composer-expand wait,250 assert,editor,0,expanded,440,540 assert,editor-content,0,whole \
        key,escape wait,250 assert,editor,0,compact,280,280 "assert,draft,0,committed,$long_draft" \
        button,send assert,editor,0,compact,55,56 assert,draft,0,committed, assert,counts,0,0,0,1,0
fi
