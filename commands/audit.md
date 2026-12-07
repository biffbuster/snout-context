---
description: Audit this project's agent context — instruction files, skills, commands, agents and AI-written docs: cost per session, last use, authorship, and what is dead weight
argument-hint: "[--days 30] [--map] [--json] [--all] [--archive <paths>] [--restore [id]]"
---

!`node "${CLAUDE_PLUGIN_ROOT}/dist/snout.mjs" audit context $ARGUMENTS`

Show the output as written. Review proposed archive candidates with the user before moving files.
