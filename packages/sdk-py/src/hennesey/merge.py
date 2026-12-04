"""Line-based three-way merge (diff3) for the three-way-text-merge workspace policy."""
from __future__ import annotations

import difflib


def _lines(s: str) -> list[str]:
    return s.splitlines(keepends=True)


def _changes(base: list[str], other: list[str]) -> list[tuple[int, int, list[str]]]:
    """Hunks (base_start, base_end, replacement) turning base into other."""
    sm = difflib.SequenceMatcher(a=base, b=other, autojunk=False)
    return [(i1, i2, other[j1:j2]) for tag, i1, i2, j1, j2 in sm.get_opcodes() if tag != "equal"]


def three_way_merge(base: str, ours: str, theirs: str) -> tuple[bool, str, int]:
    """Returns (clean, merged_text, conflict_count). Conflicts are marked diff3-style."""
    if ours == theirs or base == theirs:
        return True, ours, 0
    if base == ours:
        return True, theirs, 0
    b, o, t = _lines(base), _lines(ours), _lines(theirs)
    hunks = sorted([(s, e, r, "ours") for s, e, r in _changes(b, o)] + [(s, e, r, "theirs") for s, e, r in _changes(b, t)], key=lambda h: (h[0], h[1]))
    out: list[str] = []
    conflicts = 0
    pos = 0
    i = 0
    while i < len(hunks):
        start, end, repl, side = hunks[i]
        group = [hunks[i]]
        j = i + 1
        while j < len(hunks) and (hunks[j][0] < end or (hunks[j][0] == start == end == hunks[j][1])):
            end = max(end, hunks[j][1])
            group.append(hunks[j])
            j += 1
        out.extend(b[pos:start])
        sides = {h[3] for h in group}
        if len(sides) == 1:
            cursor = start
            for s, e, r, _ in group:
                out.extend(b[cursor:s])
                out.extend(r)
                cursor = e
            out.extend(b[cursor:end])
        else:
            def side_text(name: str) -> list[str]:
                res: list[str] = []
                cursor = start
                for s, e, r, sd in group:
                    if sd != name:
                        continue
                    res.extend(b[cursor:s])
                    res.extend(r)
                    cursor = e
                res.extend(b[cursor:end])
                return res
            so, st = side_text("ours"), side_text("theirs")
            if so == st:
                out.extend(so)
            else:
                conflicts += 1
                nl = lambda xs: [x if x.endswith("\n") else x + "\n" for x in xs]  # noqa: E731
                out += ["<<<<<<< ours\n", *nl(so), "||||||| base\n", *nl(b[start:end]), "=======\n", *nl(st), ">>>>>>> theirs\n"]
        pos = end
        i = j
    out.extend(b[pos:])
    return conflicts == 0, "".join(out), conflicts
