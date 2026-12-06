#!/usr/bin/env python3
"""Determine which CI QA jobs a diff reaches (modeled on unbrowse-core's ci-scope.py).

Reads changed file paths from stdin, prints `qa=true|false` and `docs_only=true|false` to stdout
(suitable for `$GITHUB_OUTPUT`) and human reasons to stderr. Fails closed (`qa=true`) whenever
`--complete false`, on push/nightly/dispatch, or if any workflow/QA/source/spec file changed.
"""

import argparse
import re
import sys

DOCS_ONLY_RE = re.compile(r"^(?:README|CONTRIBUTING|LICENSE|CHANGELOG)(?:\.md)?$|^docs/.*\.md$")
QA_SENSITIVE_RE = re.compile(
    r"^(?:packages/|template/|qa-spec/|\.github/(?:qa|scripts|workflows)/|\.agents/skills/|package\.json$|pnpm-lock\.yaml$|eslint\.config\.js$)"
)


def classify(paths, event="pull_request", complete=True):
    reasons = []
    if event != "pull_request":
        reasons.append(f"event={event}: running full QA scope")
        return {"qa": True, "docs_only": False, "reasons": reasons}
    if not complete:
        reasons.append("incomplete git diff: failing closed to qa=true")
        return {"qa": True, "docs_only": False, "reasons": reasons}

    cleaned = [p.strip() for p in paths if p.strip()]
    if not cleaned:
        reasons.append("empty diff: failing closed to qa=true")
        return {"qa": True, "docs_only": False, "reasons": reasons}

    if all(DOCS_ONLY_RE.match(p) for p in cleaned):
        reasons.append(f"docs-only change ({len(cleaned)} file(s)): skipping agent QA")
        return {"qa": False, "docs_only": True, "reasons": reasons}

    hits = [p for p in cleaned if QA_SENSITIVE_RE.match(p)]
    if hits:
        reasons.append(f"touched QA-sensitive path(s): {', '.join(hits[:5])}")
        return {"qa": True, "docs_only": False, "reasons": reasons}

    reasons.append("no QA-sensitive paths touched")
    return {"qa": False, "docs_only": False, "reasons": reasons}


def main(argv=None):
    parser = argparse.ArgumentParser(description="Classify CI QA scope from changed file paths on stdin.")
    parser.add_argument("--event", default="pull_request")
    parser.add_argument("--complete", default="true")
    args = parser.parse_args(argv)

    complete = args.complete.lower() == "true"
    paths = sys.stdin.read().splitlines()
    res = classify(paths, event=args.event, complete=complete)
    print(f"qa={'true' if res['qa'] else 'false'}")
    print(f"docs_only={'true' if res['docs_only'] else 'false'}")
    for r in res["reasons"]:
        print(r, file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
