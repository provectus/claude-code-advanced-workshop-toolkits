# corporate-toolkit

Team-wide Claude Code standards packaged as a plugin.

| Component | Name | What it does |
|-----------|------|--------------|
| Command | `/corporate-toolkit:standup [days]` | Drafts a standup update from your recent git activity |
| Skill | `pr-description` | Writes PR descriptions using the company template (auto-triggers) |
| Agent | `security-reviewer` | Reviews changes for secrets, injection, and auth issues |
| Hook | `protect-env.mjs` (PreToolUse) | Blocks Claude from writing `.env` / `.env.*` files, through Edit/Write/MultiEdit or Bash |

## Install

```
/plugin marketplace add provectus/claude-code-advanced-workshop-toolkits
/plugin install corporate-toolkit@corporeation-claude-plugin
```

## The .env hook

`scripts/protect-env.mjs` runs before Edit, Write, MultiEdit, NotebookEdit and Bash. It needs Node 20 or newer (on Windows, run Claude Code with Git Bash).

- File tools: blocked when the target is `.env` or `.env.*` (`.envrc` is not affected).
- Bash: blocked when the command writes to one: `>`/`>>` redirects, `tee`, `sed -i`, `perl -i`, `awk -i inplace`, `cp`/`mv`/`ln` onto it, `rm`, `truncate`, `touch`, `dd of=`, `git checkout/restore`, `find -delete`/`-exec`, `xargs`, and inline `python -c`/`node -e` scripts that open it for writing. Reads (`cat`, `grep`, `head`, `source`, `diff`) still run.

The Bash check reads the command text, so it is a guardrail, not a sandbox: a script file that writes `.env`, run with `bash script.sh`, gets past it. Run the tests with `node --test plugins/corporate-toolkit/tests/protect-env.test.mjs`.
