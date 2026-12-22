#!/usr/bin/env python3
# SPDX-FileCopyrightText: Max Health Inc.
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
"""
Generate AI-powered changelog from commit messages.
Called by the release-orchestrator.yml workflow.

Strategy:
1. Get commit SHAs in the release range
2. Read each commit's subject and body via git log
3. Feed them to OpenAI to generate a grouped changelog
"""

import os
import subprocess
import sys


MAX_BODY_CHARS = 400


def commits_since(ref: str) -> list[str]:
    """Non-merge commits after `ref` up to HEAD."""
    result = subprocess.run(
        ["git", "log", f"{ref}..HEAD", "--pretty=format:%H", "--no-merges"],
        capture_output=True, text=True, check=True,
    )
    return [s.strip() for s in result.stdout.strip().split("\n") if s.strip()]


def get_commit_messages(commit_shas: list[str]) -> str:
    """Read subject, author and body for each commit in the range."""
    if not commit_shas:
        return ""

    # --no-walk keeps git to the listed revisions instead of their ancestry
    result = subprocess.run(
        [
            "git", "log", "--no-walk", "--stdin",
            "--pretty=format:%h%x00%s%x00%an%x00%b%x1e",
        ],
        input="\n".join(commit_shas),
        capture_output=True, text=True,
    )
    if result.returncode != 0:
        print(f"⚠️  Could not read commit messages: {result.stderr.strip()}")
        return ""

    entries = []
    for record in result.stdout.split("\x1e"):
        fields = record.strip("\n").split("\x00")
        if len(fields) < 4:
            continue
        short_sha, subject, author, body = fields
        entry = f"{short_sha} - {subject} ({author})"
        body = body.strip()
        if body:
            entry += "\n" + body[:MAX_BODY_CHARS]
        entries.append(entry)

    return "\n\n".join(entries)


def main():
    api_key = os.environ.get("OPENAI_API_KEY")
    if not api_key:
        print("⚠️  Warning: OPENAI_API_KEY not set, skipping AI generation")
        sys.exit(0)

    try:
        from openai import OpenAI
    except ImportError:
        print("⚠️  Warning: openai package not available, skipping AI generation")
        sys.exit(0)

    pr_title = os.environ.get("PR_TITLE", "")
    pr_body = os.environ.get("PR_BODY", "")
    pr_url = os.environ.get("PR_URL", "")
    current_version = os.environ.get("RELEASE_VERSION", "") or "unknown"
    stable = os.environ.get("RELEASE_TYPE", "") in ("RELEASE", "production")
    from_ref = os.environ.get("CHANGELOG_FROM_REF", "")
    if not from_ref:
        print("⚠️  CHANGELOG_FROM_REF not set, skipping AI generation")
        sys.exit(0)
    commit_shas, commit_description = commits_since(from_ref), f"since {from_ref}"

    if not commit_shas:
        print(f"ℹ️  No new commits {commit_description}")
        with open("changelog_entry.txt", "w") as f:
            f.write("\n- 🔧 Chores & Improvements: Internal maintenance and updates\n")
        sys.exit(0)

    print(f"📝 Found {len(commit_shas)} commits ({commit_description})")

    input_text = get_commit_messages(commit_shas)

    if not input_text.strip():
        print("ℹ️  No content to analyze")
        with open("changelog_entry.txt", "w") as f:
            f.write("\n- 🔧 Chores & Improvements: Internal maintenance and updates\n")
        sys.exit(0)

    print(f"📝 Analyzing commit messages ({commit_description})")

    try:
        client = OpenAI(api_key=api_key)

        stable_note = (
            "This is a STABLE RELEASE - accumulate ALL significant changes from alpha, beta, and rc versions."
            if stable
            else f"This is a pre-release ({current_version}) - show ONLY changes since the last release."
        )

        source_instruction = (
            "Each block below is one commit: a header line with short SHA, subject and author, "
            "optionally followed by the commit body explaining the reasoning."
        )

        prompt = f"""Analyze these commit messages and create a concise changelog entry.

{stable_note}

PR Title: {pr_title}
PR Description: {pr_body[:500] if pr_body else "No description"}

{source_instruction}
Your task: Create a concise, high-level changelog by grouping related changes.

Format the changelog with these categories (only include categories that apply):
- ✨ Features (new functionality)
- 🐛 Bug Fixes (fixes to existing functionality)
- 📚 Documentation (documentation changes)
- 🔧 Chores & Improvements (maintenance, refactoring, CI/CD)
- ⚠️  Breaking Changes (if any)

IMPORTANT RULES:
1. Skip ALL "update" commits unless they have meaningful context
2. Skip merge commits (e.g., "Merge develop into beta")
3. Skip metadata commits (e.g., "chore: update version metadata")
4. Group duplicate/similar fixes together
5. Be concise - combine related changes into single bullets
6. Focus on user-facing or developer-relevant changes only
{"7. For stable releases: Group and summarize all major features/fixes from pre-releases" if stable else ""}

If NO meaningful changes are found (only "update" commits), output:
"- 🔧 Chores & Improvements: Internal updates and maintenance"

Commit messages ({commit_description}):
```
{input_text}
```

Generate a clean, professional changelog entry:"""

        response = client.responses.create(
            model="gpt-5-nano",
            input=prompt,
            instructions="You are a helpful assistant that creates changelog entries from commit messages. Be concise, use the specified emoji categories, and group related changes together.",
            max_output_tokens=1000,
            reasoning={"effort": "minimal"},
            text={"verbosity": "low"},
        )

        if response.output_text:
            changelog = response.output_text.strip()
            if not changelog.startswith("\n"):
                changelog = "\n" + changelog
            if pr_url:
                changelog += f"\n\n**Full Changelog**: {pr_url}\n"

            with open("changelog_entry.txt", "w", encoding="utf-8") as f:
                f.write(changelog)

            print("✅ Generated AI-powered changelog entry")
            print(changelog)
        else:
            print("⚠️  No output from OpenAI, skipping")
            sys.exit(0)

    except Exception as e:
        print(f"⚠️  Error generating AI summary: {e}")
        sys.exit(0)


if __name__ == "__main__":
    main()
