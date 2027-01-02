#!/usr/bin/env python3
"""Inventory static Tooltip call sites in Alma Go and Hrafn Rust sources."""

import argparse
import csv
import os
import re
from bisect import bisect_right
from collections import Counter
from pathlib import Path
from typing import NamedTuple


class Call(NamedTuple):
    side: str
    file: str
    line: int
    column: int
    symbol: str
    variant: str
    status: str
    evidence: str


TOKENS = re.compile(
    r'''(?P<comment>//[^\n]*|/\*[\s\S]*?\*/)'''
    r'''|(?P<literal>r(?P<hashes>#*)"[\s\S]*?"(?P=hashes)|"(?:\\.|[^"\\])*"|`[^`]*`|'(?:\\.|[^'\\\n])')'''
    r'''|(?P<code>[A-Za-z_]\w*|::|[^\s])'''
)
ALMA_HELPERS = {
    "szTitleTip": "system-title-style",
    "z6Title": "system-title-style",
    "ux9TitleTip": "elapsed-title",
    "themeTip": "themed",
    "a1KbdTip": "shortcut",
    "tbTip": "shortcut",
    "artTip": "artifact-rail",
    "apTip": "approval-panel",
    "cvTooltip": "chat-view",
    "gwlTooltip": "live-window",
    "mrTipBase": "animated-base",
    "mrTooltip": "composer-rich",
    "poTooltip": "prompt-optimize",
    "spTooltip": "speech",
    "supTooltip": "support",
    "ux29Card": "thread-hover-card",
    "modelTip": "model-details",
    "usSRadixTip": "usage-chart",
    "botRoomMemberTip": "room-member-card",
    "lzCapRegionTip": "capture-region",
}
SKIP_DIRS = {"target", "vendor", "third_party", "node_modules", "scripts", "tests", "testdata", "fixtures"}


def list_sources(root: Path, extension: str):
    paths = []
    for directory, subdirs, files in os.walk(root):
        subdirs[:] = [name for name in subdirs if not name.startswith(".") and name not in SKIP_DIRS]
        for name in files:
            path = Path(directory) / name
            if (
                path.suffix == extension
                and not name.startswith(".")
                and path.stem not in {"test", "tests"}
                and not path.stem.endswith(("_test", "_tests"))
                and not path.is_symlink()
            ):
                paths.append(path)
    return sorted(paths)


def get_rust_test_item_end(tokens: list[str], start: int) -> int:
    depth = 0
    for index in range(start, len(tokens)):
        token = tokens[index]
        if token == "{":
            depth += 1
        elif token == "}":
            depth -= 1
            if depth == 0:
                return index + 1
        elif token == ";" and depth == 0:
            return index + 1
    return len(tokens)


def get_alma_variant(tokens: list[str], index: int, file: str) -> str | None:
    name = tokens[index]
    previous = tokens[index - 1] if index else ""
    receiver = tokens[index - 2] if index >= 2 and previous == "." else ""
    if name == "Tooltip":
        if receiver == "theme" or (previous != "." and file == "internal/theme/theme.go"):
            return "themed-hook"
        if previous == ".":
            return "builder-text"
    if name == "SetToolTip" and previous == ".":
        return "native-tray"
    if name in {"TooltipBase", "TooltipBaseDelay"} and receiver == "ui":
        return "delay-override" if name == "TooltipBaseDelay" else "anchored-base"
    if name == "draw" and receiver in {"heatTip", "chartTip"}:
        return "usage-chart"
    if name == "hover" and previous == ".":
        # In Alma's app package, cvTip is the only receiver with this method.
        return "hover-delay" if file.startswith("internal/app/") else None
    return ALMA_HELPERS.get(name)


def get_hrafn_variant(tokens: list[str], index: int) -> str | None:
    if tokens[index] == "browser_icon_button" and index and tokens[index - 1] != "fn":
        return "browser-control"
    if index == 0 or tokens[index - 1] != ".":
        return None
    if tokens[index] == "tooltip_show_delay":
        return "delay-override"
    if tokens[index] not in ("tooltip", "desktop_tip"):
        return None
    argument = index + 2
    prefix = ""
    if tokens[argument:argument + 2] == ["footer_hint", "("]:
        prefix = "footer-"
        argument += 2
    while tokens[argument + 1:argument + 2] == ["::"] and tokens[argument] != "Tooltip":
        argument += 2
    if tokens[argument:argument + 2] == ["Tooltip", "::"]:
        return prefix + tokens[argument + 2]
    first = tokens[argument:argument + 1]
    if first and first[0].startswith(('"', 'r"', 'r#')):
        return prefix + "string"
    if first in (["move"], ["|"], ["async"]):
        return prefix + "closure"
    return prefix + "expression"


def list_calls(side: str, root: Path, extension: str):
    for path in list_sources(root, extension):
        file = path.relative_to(root).as_posix()
        source = path.read_text(encoding="utf-8")
        matches = [match for match in TOKENS.finditer(source) if match.lastgroup != "comment"]
        tokens = [match[0] for match in matches]
        newlines = [match.start() for match in re.finditer("\n", source)]
        test_end = 0
        for index, name in enumerate(tokens[:-1]):
            if index < test_end:
                continue
            if side == "hrafn" and tokens[index:index + 7] == ["#", "[", "cfg", "(", "test", ")", "]"]:
                test_end = get_rust_test_item_end(tokens, index + 7)
                continue
            if tokens[index + 1] != "(":
                continue
            if side == "alma":
                variant = get_alma_variant(tokens, index, file)
            else:
                variant = get_hrafn_variant(tokens, index)
            if variant is None:
                continue
            start = matches[index].start()
            line_index = bisect_right(newlines, start)
            line_start = newlines[line_index - 1] + 1 if line_index else 0
            if side == "alma" and re.match(r"\s*func\s*(?:\([^)]*\)\s*)?$", source[line_start:start]):
                continue
            next_line = source.find("\n", matches[min(index + 2, len(matches) - 1)].start())
            end = len(source) if next_line == -1 else next_line
            evidence = " ".join(source[start:end].split())
            if len(evidence) > 200:
                evidence = evidence[:197] + "..."
            yield Call(side, file, line_index + 1, start - line_start + 1,
                       name, variant, "UNVERIFIED", evidence)


def main():
    parser = argparse.ArgumentParser(
        description=__doc__,
        epilog=("Static candidates only. The scan covers Go/Rust source and excludes vendored code, "
                "scripts and conventional tests. File, line and column locate the call symbol within its "
                "source root. Evidence is a whitespace-normalized excerpt. Call sites in a wrapper and "
                "its callers may both appear. The scan uses known symbols and helpers without resolving "
                "aliases, macros, arbitrary Rust cfg expressions, new custom renderers or call reachability. "
                "All rows start UNVERIFIED. Hover behavior, timing, rendering and parity require runtime evidence."),
    )
    parser.add_argument("alma_src", type=Path, help="Alma desktop-native source root")
    parser.add_argument("hrafn_src", type=Path, help="Hrafn desktop/src source root")
    parser.add_argument("output", type=Path, help="new destination TSV (existing files are preserved)")
    args = parser.parse_args()
    roots = (("alma", args.alma_src, ".go"), ("hrafn", args.hrafn_src, ".rs"))
    output = args.output.resolve()
    for _, root, _ in roots:
        if not root.is_dir():
            parser.error(f"source directory does not exist: {root}")
        if root.resolve() in output.parents or root.resolve() == output:
            parser.error(f"output must be outside the source directory: {root}")

    rows = [row for side, root, extension in roots for row in list_calls(side, root, extension)]
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("x", encoding="utf-8", newline="") as stream:
        writer = csv.writer(stream, delimiter="\t", lineterminator="\n")
        writer.writerow(Call._fields)
        writer.writerows(rows)
    counts = Counter(row.side for row in rows)
    print(f"Alma: {counts['alma']} | Hrafn: {counts['hrafn']} | UNVERIFIED | {args.output}")


if __name__ == "__main__":
    main()
