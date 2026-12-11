#!/usr/bin/env python3
"""Build the updater's highlights from the PRs in GitHub's generated changelog."""

import json
import re
import subprocess
import sys


# These changes shipped before the PR template had a Release note section.
EARLIER_HIGHLIGHTS = {
    14: "- **Faster canvas on macOS.** Pan and zoom large projects more smoothly with lower memory use.",
    13: "- **Codex and Claude Code.** Lane now uses the installed CLIs directly, with access to the models they support.",
    11: "- **Inline text editing on Linux and Windows.** Double-click text in a frame to start typing right away.",
}
RELEASE_NOTE_SECTION = re.compile(r"^## Release notes?[ \t]*\r?$", re.IGNORECASE | re.MULTILINE)
NEXT_SECTION = re.compile(r"^#{1,2}[ \t]+", re.MULTILINE)
BOLD_BULLET = re.compile(r"^[-*][ \t]+(\*\*[^*\n]+\.\*\*[ \t]+\S.*)$")


def changelog_pull_requests(changelog, repository):
    pattern = rf"^[-*] .* in https://github\.com/{re.escape(repository)}/pull/([0-9]+)[ \t]*$"
    numbers = [int(number) for number in re.findall(pattern, changelog, re.MULTILINE)]
    return list(dict.fromkeys(reversed(numbers)))


def pull_request_bodies(repository, numbers):
    owner, name = repository.split("/", 1)
    bodies = {}
    for start in range(0, len(numbers), 25):
        batch = numbers[start:start + 25]
        fields = " ".join(f"pr{number}: pullRequest(number: {number}) {{ body }}" for number in batch)
        query = (
            "query($owner: String!, $name: String!) { "
            f"repository(owner: $owner, name: $name) {{ {fields} }} }}"
        )
        response = subprocess.run(
            ["gh", "api", "graphql", "--input", "-"],
            input=json.dumps({"query": query, "variables": {"owner": owner, "name": name}}),
            text=True,
            stdout=subprocess.PIPE,
        )
        if response.returncode != 0:
            print("::warning::Could not read some PRs for the in-app release highlights.", file=sys.stderr)
            continue
        entries = json.loads(response.stdout)["data"]["repository"] or {}
        bodies.update({number: (entries.get(f"pr{number}") or {}).get("body") or "" for number in batch})
    return bodies


def authored_highlights(body):
    body = re.sub(r"<!--[\s\S]*?-->", "", body)
    section = RELEASE_NOTE_SECTION.search(body)
    if not section:
        return []
    content = NEXT_SECTION.split(body[section.end():], maxsplit=1)[0]
    return [f"- {match[1]}" for line in content.splitlines() if (match := BOLD_BULLET.fullmatch(line.strip()))]


def render_highlights(repository, numbers, bodies):
    items = []
    earlier_highlights = EARLIER_HIGHLIGHTS if repository == "phgoff/lane" else {}
    for number in numbers:
        highlights = authored_highlights(bodies.get(number, ""))
        if highlights:
            items.extend(highlights)
        elif number in earlier_highlights:
            items.append(earlier_highlights[number])
    return "## What's new\n\n" + "\n".join(dict.fromkeys(items)) + "\n" if items else ""


if __name__ == "__main__":
    repo = sys.argv[1]
    pull_requests = changelog_pull_requests(sys.stdin.read(), repo)
    sys.stdout.write(render_highlights(repo, pull_requests, pull_request_bodies(repo, pull_requests)))
