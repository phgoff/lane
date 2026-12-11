#!/usr/bin/env python3
"""Render release notes from Git history and published stable tags on stdin."""

import html
import re
import subprocess
import sys
from urllib.parse import quote


MAX_CHANGES = 12
CONVENTIONAL_SUBJECT = re.compile(r"^([a-z]+)(?:\(([^)]+)\))?!?: (.+)$")
PULL_REQUEST = re.compile(r" \(#([0-9]+)\)$")
ASSETS = (
    ("macOS (Apple Silicon)", (("DMG", "macos-aarch64.dmg"), ("tar.gz", "macos-aarch64.tar.gz"))),
    ("Windows (x64)", (("Installer", "windows-x86_64-setup.exe"), ("Portable ZIP", "windows-x86_64.zip"))),
    ("Linux (x64)", (("Debian package", "linux-x86_64.deb"), ("tar.gz", "linux-x86_64.tar.gz"))),
)


def find_stable_tag(sha, published_tags):
    for tag in published_tags:
        ancestor = subprocess.run(
            ["git", "merge-base", "--is-ancestor", f"refs/tags/{tag}", sha],
            stderr=subprocess.DEVNULL,
        )
        if ancestor.returncode == 0:
            return tag
    return None


def markdown_text(text):
    return re.sub(r"([\\`*_\[\]~])", r"\\\1", html.escape(text, quote=False))


def recent_changes(repo_url, revision_range):
    log = subprocess.check_output(
        ["git", "log", "--first-parent", "--format=%H%x09%s", revision_range, "--"],
        text=True,
    )
    for line in log.split("\n")[:-1]:
        commit, subject = line.split("\t", 1)
        pull_request = PULL_REQUEST.search(subject)
        title = subject[:pull_request.start()] if pull_request else subject
        conventional = CONVENTIONAL_SUBJECT.fullmatch(title)
        if conventional:
            kind, scope, title = conventional.groups()
            if kind in {"build", "ci", "test"}:
                continue
            title = title[:1].upper() + title[1:]
            if scope:
                title += f" ({scope.replace(',', ', ')})"
        if pull_request:
            number = pull_request[1]
            source = f"[#{number}]({repo_url}/pull/{number})"
        else:
            source = f"[`{commit[:7]}`]({repo_url}/commit/{commit})"
        yield f"- {markdown_text(title)} {source}"


def render_notes(version, tag, repository, sha, published_tags):
    repo_url = f"https://github.com/{repository}"
    is_nightly = tag == "nightly"
    baseline = find_stable_tag(sha, (published_tag for published_tag in published_tags if published_tag != tag))
    revision_range = f"refs/tags/{baseline}..{sha}" if baseline else sha
    changes = list(recent_changes(repo_url, revision_range))

    title = f"Lane Nightly ({markdown_text(version)})" if is_nightly else f"Lane {markdown_text(tag)}"
    lines = [f"# {title}", ""]
    if baseline:
        lines.append(f"## What's changed since {markdown_text(baseline)}")
    else:
        lines.append("## Recent changes")
    lines += ["", *changes[:MAX_CHANGES]]
    if len(changes) > MAX_CHANGES:
        lines += ["", f"Showing the latest {MAX_CHANGES} changes."]
    if not changes:
        lines.append("No user-facing changes since Stable." if baseline else "No user-facing changes found.")

    download_url = f"{repo_url}/releases/download/{quote(tag, safe='')}"
    lines += ["", "## Download", "", "| Platform | Downloads |", "| --- | --- |"]
    for platform, assets in ASSETS:
        links = [f"[{label}]({download_url}/Lane-{quote(version, safe='')}-{suffix})" for label, suffix in assets]
        lines.append(f"| {platform} | {' · '.join(links)} |")
    if baseline:
        history_link = f"[Full changelog]({repo_url}/compare/{quote(baseline, safe='')}...{sha})"
    else:
        history_link = f"[Commit history]({repo_url}/commits/{sha})"
    channel = "Nightly" if is_nightly else "Stable"
    build_type = "Rolling prerelease" if is_nightly else "Stable release"
    lines += [
        "",
        f"If you already have Lane, select **{channel}** in **Settings → Updates**.",
        "",
        f"{build_type} built from [`{sha[:7]}`]({repo_url}/commit/{sha}). "
        f"{history_link} · [SHA-256 checksums]({download_url}/SHA256SUMS.txt)",
    ]
    return "\n".join(lines)


if __name__ == "__main__":
    print(render_notes(*sys.argv[1:], sys.stdin.read().split()))
