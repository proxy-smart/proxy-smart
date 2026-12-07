#!/usr/bin/env python3
# SPDX-FileCopyrightText: Max Health Inc.
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
"""Insert changelog_entry.txt into CHANGELOG.md under the current package.json version."""

import json
import re
from datetime import datetime


def insert(content: str, entry: str, version: str, today: str) -> str:
    version_base = version.split('+')[0]
    version_match = re.search(rf'## \[{re.escape(version_base)}[^\]]*\]', content)

    if version_match:
        header_end = content.find('\n', version_match.end())
        next_section = re.search(r'\n## \[', content[header_end:])
        insert_pos = header_end + next_section.start() if next_section else len(content)
        return content[:insert_pos] + '\n' + entry + '\n' + content[insert_pos:]

    unreleased_match = re.search(r'## \[Unreleased\].*?\n', content)
    if unreleased_match:
        insert_pos = unreleased_match.end()
    else:
        first_heading = re.search(r'^# .*?\n', content, re.MULTILINE)
        insert_pos = first_heading.end() if first_heading else 0
    return content[:insert_pos] + f'\n## [{version_base}] - {today}\n{entry}\n' + content[insert_pos:]


def main() -> None:
    with open('CHANGELOG.md', encoding='utf-8') as f:
        content = f.read()
    with open('changelog_entry.txt', encoding='utf-8') as f:
        entry = f.read()
    with open('package.json', encoding='utf-8') as f:
        version = json.load(f).get('version', 'unknown')

    with open('CHANGELOG.md', 'w', encoding='utf-8') as f:
        f.write(insert(content, entry, version, datetime.now().strftime('%Y-%m-%d')))
    print(f"✅ Updated CHANGELOG.md for version {version.split('+')[0]}")


if __name__ == '__main__':
    main()
