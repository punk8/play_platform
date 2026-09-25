"""Re-check the audit package's scope table against the files on disk.

The table in AUDIT-PACKAGE.md lists every contract in scope with its line count and the first 16 hex of its
SHA-256. A table that drifts from the tree is worse than no table, so this re-derives both from the files
and reports every row that no longer matches.

    python3 play402_FE/verification/check-audit-scope.py
"""
import hashlib
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
PACK = ROOT / "AUDIT-PACKAGE.md"
ROW = re.compile(r"^\| `(src/[^`]+)` \| (\d+) \| `([0-9a-f]{16})` \|")

def main() -> int:
    rows = [ROW.match(line) for line in PACK.read_text().splitlines()]
    rows = [m for m in rows if m]
    if not rows:
        print("no scope rows found in AUDIT-PACKAGE.md")
        return 2
    problems = []
    listed = set()
    for match in rows:
        rel, lines, digest = match.group(1), int(match.group(2)), match.group(3)
        listed.add(rel)
        path = ROOT / "x402" / rel
        if not path.exists():
            problems.append(f"{rel}: listed but not on disk")
            continue
        data = path.read_bytes()
        if data.decode().count("\n") != lines:
            problems.append(f"{rel}: {lines} lines listed, {data.decode().count(chr(10))} on disk")
        if hashlib.sha256(data).hexdigest()[:16] != digest:
            problems.append(f"{rel}: hash has changed")

    # Anything with logic that the table does not mention at all.
    for path in sorted((ROOT / "x402" / "src").rglob("*.sol")):
        rel = f"src/{path.relative_to(ROOT / 'x402' / 'src')}"
        if rel in listed or "/interfaces/" in rel:
            continue
        if rel in ("src/Play402.sol", "src/platform/PlatformTimelock.sol"):
            continue  # named in the pack as out of scope, with the reason
        problems.append(f"{rel}: on disk but not in the scope table")

    for problem in problems:
        print(problem)
    print(f"{len(rows)} rows checked, {len(problems)} problems")
    return 1 if problems else 0

if __name__ == "__main__":
    sys.exit(main())
