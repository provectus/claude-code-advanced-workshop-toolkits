#!/usr/bin/env node
// PreToolUse hook: block Claude from writing to .env files.
//
// Covers two routes:
//   1. Edit / Write / MultiEdit / NotebookEdit: blocks when the target file is .env or .env.*
//   2. Bash: blocks commands that write to .env or .env.* (redirects, tee, sed -i, cp/mv onto it,
//      rm, truncate, dd of=, perl -i, awk -i inplace, git checkout/restore, inline scripts that
//      open it for writing). Reads such as cat, grep, head, source and diff stay allowed.
//
// Receives the tool call as JSON on stdin. Exit code 2 blocks the call and sends stderr back to
// Claude. Any other outcome allows it.
//
// The Bash check is pattern matching on the command text, so it is a guardrail, not a sandbox.
// A command can still get past it (for example a script file that writes .env, run with bash).

import path from 'node:path'

const MESSAGE =
  'Blocked by corporate-toolkit: writing to .env files is not allowed, through any tool or shell command. Ask the user to change secrets manually.'

// .env, .env.local, .env.production, .env.example ... but not .envrc or .environment.
const ENV_NAME = /^\.env(\.[^/\\]+)?$/

const stripQuotes = (s) => s.replace(/^['"]+|['"]+$/g, '')

export function isEnvPath(p) {
  if (!p) return false
  const clean = stripQuotes(String(p).trim()).replace(/[)}\]]+$/, '')
  return ENV_NAME.test(path.posix.basename(clean.replace(/\\/g, '/')))
}

// Split a command into rough segments at ; && || | & and newlines. Quotes are ignored on
// purpose: a command nested in bash -c "..." gets scanned the same way as a top-level one.
const segmentsOf = (cmd) => cmd.split(/\|\||&&|[;|&\n]/).map((s) => s.trim()).filter(Boolean)

// Whitespace tokens with quotes stripped, for the same reason.
const tokensOf = (seg) => seg.split(/\s+/).map(stripQuotes).filter(Boolean)

const isOption = (t) => t.startsWith('-')

// Names of variables assigned a .env path anywhere in the command, e.g. F=.env or F="cfg/.env".
function envVariables(cmd) {
  const vars = new Set()
  const re = /(?:^|[\s;&|(])(?:export\s+|local\s+|declare\s+)?([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;&|]+)/g
  for (const m of cmd.matchAll(re)) if (isEnvPath(m[2])) vars.add(m[1])
  return vars
}

function makeTargetCheck(cmd) {
  const vars = envVariables(cmd)
  return (target) => {
    if (isEnvPath(target)) return true
    // $F, ${F}, "$F" where F holds a .env path
    for (const m of String(target).matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)) if (vars.has(m[1])) return true
    return false
  }
}

// Output redirections: > >> >| &> &>> 2> 1>> <> (but not >&2, which points at a descriptor).
const REDIRECT = /(?:&>>?|\d*>>?\|?|<>)\s*("[^"]*"|'[^']*'|[^\s;&|<>]+)/g

function writesByRedirect(cmd, isTarget) {
  for (const m of cmd.matchAll(REDIRECT)) {
    const target = m[1]
    if (/^&\d*$/.test(target)) continue
    if (isTarget(target)) return `redirect to ${stripQuotes(target)}`
  }
  return null
}

// Does an exec'd command (after find -exec or xargs) write to the files it is handed?
function execWrites(args) {
  const [first, ...rest] = args.filter((x) => !/^(sudo|env|command)$/.test(x))
  const c = path.posix.basename(first ?? '')
  if (['rm', 'unlink', 'shred', 'truncate', 'tee', 'mv', 'cp', 'touch', 'dd'].includes(c)) return true
  if (['sed', 'gsed', 'perl', 'ruby'].includes(c)) return rest.some((x) => /^-[A-Za-z]*i/.test(x) || x.startsWith('--in-place'))
  if (['sh', 'bash', 'zsh'].includes(c)) return rest.some((x) => /(>|\bsed\b.*-i|\btee\b|\brm\b)/.test(x))
  return false
}

const INLINE_INTERPRETERS = new Set(['python', 'python3', 'node', 'ruby', 'perl', 'php', 'deno', 'bun'])
const WRITE_CODE =
  /(open\s*\([^)]*,\s*['"][wax+]|write_text|write_bytes|writeFile|appendFile|createWriteStream|File\.write|fopen\s*\([^)]*['"][wax]|file_put_contents|os\.rename|os\.replace|shutil\.(copy|move)|unlink|rmSync|renameSync|copyFile)/

function writesByCommand(seg, isTarget, fullMentionsEnv) {
  const t = tokensOf(seg)
  const after = (i) => t.slice(i + 1)
  const operands = (i) => after(i).filter((x) => !isOption(x))
  const anyTarget = (list) => list.find((x) => isTarget(x))

  for (let i = 0; i < t.length; i++) {
    const cmd = path.posix.basename(t[i])
    const rest = after(i)

    switch (cmd) {
      case 'tee': {
        const hit = anyTarget(operands(i))
        if (hit) return `tee into ${hit}`
        break
      }
      case 'sed':
      case 'gsed': {
        const inPlace = rest.some((x) => /^-[A-Za-z]*i/.test(x) || x.startsWith('--in-place'))
        const hit = inPlace && anyTarget(rest)
        if (hit) return `sed -i on ${hit}`
        break
      }
      case 'perl':
      case 'ruby': {
        const inPlace = rest.some((x) => /^-[A-Za-z]*i/.test(x))
        const hit = inPlace && anyTarget(rest)
        if (hit) return `${cmd} -i on ${hit}`
        break
      }
      case 'awk':
      case 'gawk': {
        const inPlace = rest.some((x, j) => (x === '-i' && rest[j + 1] === 'inplace') || x === '-iinplace')
        const hit = inPlace && anyTarget(rest)
        if (hit) return `awk -i inplace on ${hit}`
        break
      }
      case 'cp':
      case 'install':
      case 'rsync':
      case 'scp':
      case 'ln': {
        const tIdx = rest.findIndex((x) => x === '-t' || x.startsWith('--target-directory'))
        if (tIdx >= 0) {
          const dir = rest[tIdx].includes('=') ? rest[tIdx].split('=')[1] : rest[tIdx + 1]
          if (isTarget(dir)) return `${cmd} onto ${dir}`
          break
        }
        const ops = operands(i)
        const dest = ops[ops.length - 1]
        if (ops.length >= 2 && isTarget(dest)) return `${cmd} onto ${dest}`
        break
      }
      case 'mv':
      case 'rm':
      case 'unlink':
      case 'shred':
      case 'truncate':
      case 'touch': {
        const hit = anyTarget(operands(i))
        if (hit) return `${cmd} on ${hit}`
        break
      }
      case 'dd': {
        const of = rest.find((x) => x.startsWith('of='))
        if (of && isTarget(of.slice(3))) return `dd of=${of.slice(3)}`
        break
      }
      case 'find': {
        // find . -name .env -delete, or -exec/-execdir with a writing command
        const names = rest.filter((x) => isTarget(x) || /\.env/.test(x))
        if (!names.length) break
        if (rest.includes('-delete')) return `find -delete on ${names[0]}`
        const ex = rest.findIndex((x) => x === '-exec' || x === '-execdir' || x === '-ok' || x === '-okdir')
        if (ex >= 0 && execWrites(rest.slice(ex + 1))) return `find -exec writing ${names[0]}`
        break
      }
      case 'xargs': {
        // echo .env | xargs rm: the file name arrives through the pipe, so look at the whole command
        if (fullMentionsEnv && execWrites(rest)) return 'xargs writing a .env path'
        break
      }
      case 'git': {
        const sub = rest.find((x) => !isOption(x))
        if (['checkout', 'restore'].includes(sub)) {
          const hit = anyTarget(rest)
          if (hit) return `git ${sub} on ${hit}`
        }
        break
      }
    }

    // python -c "open('.env','w')", node -e "fs.writeFileSync('.env', ...)" and the like
    if (INLINE_INTERPRETERS.has(cmd.replace(/[\d.]+$/, '')) && rest.some((x) => /^-(c|e|-eval|pe|ne|E)$/.test(x))) {
      if (/\.env\b/.test(seg) && WRITE_CODE.test(seg)) return `inline ${cmd} script writing .env`
    }
  }
  return null
}

export function bashWriteReason(command) {
  const cmd = String(command ?? '')
  if (!/\.env/.test(cmd)) return null // fast path: nothing mentions .env
  const isTarget = makeTargetCheck(cmd)
  // Does the command name a .env file anywhere, even inside a pattern like '^.env$'?
  const envTokens = /(^|[^\w.])\.env(?![A-Za-z0-9_])/.test(cmd)
  const redirect = writesByRedirect(cmd, isTarget)
  if (redirect) return redirect
  for (const seg of segmentsOf(cmd)) {
    const reason = writesByCommand(seg, isTarget, envTokens)
    if (reason) return reason
  }
  return null
}

export function decide(payload) {
  const tool = payload?.tool_name
  const input = payload?.tool_input ?? {}
  if (['Edit', 'Write', 'MultiEdit'].includes(tool)) {
    return isEnvPath(input.file_path) ? `${tool} on ${input.file_path}` : null
  }
  if (tool === 'NotebookEdit') {
    return isEnvPath(input.notebook_path) ? `${tool} on ${input.notebook_path}` : null
  }
  if (tool === 'Bash') return bashWriteReason(input.command)
  return null
}

async function main() {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  let payload
  try {
    payload = JSON.parse(raw || '{}')
  } catch {
    process.exit(0) // not our input to judge; let Claude Code handle it
  }
  const reason = decide(payload)
  if (reason) {
    process.stderr.write(`${MESSAGE} (${reason})\n`)
    process.exit(2)
  }
  process.exit(0)
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('protect-env.mjs')) await main()
