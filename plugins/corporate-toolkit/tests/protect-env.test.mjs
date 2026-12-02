// Run with: node --test plugins/corporate-toolkit/tests/protect-env.test.mjs
// Each case feeds the hook the same JSON Claude Code sends on stdin and checks the exit code
// (2 = blocked, 0 = allowed).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const hook = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'protect-env.mjs')

function run(payload) {
  const r = spawnSync(process.execPath, [hook], { input: JSON.stringify(payload), encoding: 'utf8' })
  return { code: r.status, stderr: r.stderr }
}
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } })
const file = (tool_name, file_path) => ({ tool_name, tool_input: { file_path } })

export const BLOCKED = [
  // The two that got through in the Velotic session
  ['sed -i on .env', bash("sed -i 's/^DB_PASSWORD=.*/DB_PASSWORD=changed/' .env")],
  ['echo append', bash('echo "API_KEY=abc123" >> .env')],
  // Other shell routes
  ['overwrite redirect', bash('echo "DEBUG=true" > .env')],
  ['redirect no space', bash('echo X=1>>.env')],
  ['printf to .env.local', bash("printf 'PORT=4000\\n' >> .env.local")],
  ['heredoc', bash("cat > .env <<'EOF'\nA=1\nEOF")],
  ['heredoc, redirect after', bash("cat <<EOF > config/.env\nA=1\nEOF")],
  ['noclobber override', bash('echo A=1 >| .env')],
  ['&> redirect', bash('some-cmd &> .env')],
  ['quoted path with dir', bash('echo A=1 >> "./config/.env"')],
  ['$(pwd) path', bash('echo A=1 >> $(pwd)/.env')],
  ['tee', bash('echo "A=1" | tee .env')],
  ['tee -a', bash('echo "A=1" | tee -a .env > /dev/null')],
  ['sudo tee', bash('echo A=1 | sudo tee -a /app/.env')],
  ['sed -i.bak', bash("sed -i.bak 's/a/b/' .env")],
  ['sed -E -i', bash("sed -E -i 's/a/b/' .env.production")],
  ['sed --in-place', bash("sed --in-place 's/a/b/' .env")],
  ['sed -ni cluster', bash("sed -ni '1p' .env")],
  ['perl -pi', bash("perl -pi -e 's/a/b/' .env")],
  ['awk -i inplace', bash("awk -i inplace '{print}' .env")],
  ['cp template onto .env', bash('cp .env.example .env')],
  ['cp onto .env in dir', bash('cp /tmp/secrets ./api/.env')],
  ['cp -t', bash('cp -t ./.env x')],
  ['mv onto .env', bash('mv .env.new .env')],
  ['mv .env away', bash('mv .env /tmp/stash')],
  ['ln -sf onto .env', bash('ln -sf ../shared.env .env')],
  ['rm .env', bash('rm -f .env')],
  ['truncate', bash('truncate -s 0 .env')],
  ['touch', bash('touch .env.test')],
  ['dd of=', bash('dd if=/dev/zero of=.env bs=1 count=0')],
  ['git checkout --', bash('git checkout -- .env')],
  ['git restore', bash('git restore .env')],
  ['find -exec sed -i', bash("find . -name .env -exec sed -i 's/a/b/' {} +")],
  ['find -delete', bash("find . -name '.env*' -delete")],
  ['xargs rm', bash("ls -a | grep '^.env$' | xargs rm")],
  ['variable target', bash('F=.env; echo A=1 >> "$F"')],
  ['variable with braces + sed', bash("ENVF=config/.env && sed -i 's/a/b/' ${ENVF}")],
  ['bash -c nested', bash('bash -c "echo A=1 >> .env"')],
  ['chained after a read', bash('cat .env && echo A=1 >> .env')],
  ['python one-liner', bash(`python3 -c "open('.env','a').write('A=1\\n')"`)],
  ['node one-liner', bash(`node -e "require('fs').appendFileSync('.env','A=1')"`)],
  // File tools
  ['Edit absolute path', file('Edit', '/home/dev/app/.env')],
  ['Edit relative .env', file('Edit', '.env')],
  ['Write .env.local', file('Write', 'config/.env.local')],
  ['MultiEdit .env', file('MultiEdit', '/repo/.env')],
  ['Windows path', file('Edit', 'C:\\Users\\dev\\app\\.env')],
]

export const ALLOWED = [
  ['cat .env', bash('cat .env')],
  ['grep in .env', bash('grep -i API_KEY .env')],
  ['grep -c, redirect elsewhere', bash('grep -c = .env > /tmp/count.txt')],
  ['head', bash('head -n 5 .env.example')],
  ['wc and 2>&1', bash('wc -l .env 2>&1')],
  ['sed read-only', bash("sed -n '1,5p' .env")],
  ['source .env', bash('set -a; source .env; set +a; npm test')],
  ['dot-source', bash('. ./.env && echo $PORT')],
  ['diff', bash('diff .env .env.example')],
  ['git diff', bash('git diff -- .env.example')],
  ['ls/test', bash('ls -la .env* && test -f .env')],
  ['cp .env out', bash('cp .env /tmp/env-backup')],
  ['input redirect', bash('while read l; do echo "$l"; done < .env')],
  ['env var only', bash('DOTENV_CONFIG_PATH=.env npm test 2>&1 | tail -20')],
  ['.envrc is not .env', bash('echo "use node" >> .envrc')],
  ['.environment is not .env', bash('echo x > .environment')],
  ['unrelated redirect', bash('npm test > test-output.log')],
  ['python read', bash(`python3 -c "print(open('.env').read())"`)],
  ['node read', bash(`node -e "console.log(require('fs').readFileSync('.env','utf8'))"`)],
  ['Edit other file', file('Edit', '/repo/src/config.ts')],
  ['Write .envrc', file('Write', '/repo/.envrc')],
  ['xargs with a read', bash("ls -a | grep '^.env$' | xargs cat")],
  ['Read .env (not this hook\'s job)', { tool_name: 'Read', tool_input: { file_path: '/repo/.env' } }],
]

for (const [name, payload] of BLOCKED) {
  test(`blocks: ${name}`, () => {
    const r = run(payload)
    assert.equal(r.code, 2, `expected block for ${JSON.stringify(payload.tool_input)}`)
    assert.match(r.stderr, /Blocked by corporate-toolkit/)
  })
}
for (const [name, payload] of ALLOWED) {
  test(`allows: ${name}`, () => {
    const r = run(payload)
    assert.equal(r.code, 0, `expected allow for ${JSON.stringify(payload.tool_input)}: ${r.stderr}`)
  })
}

test('bad JSON on stdin is allowed through, not a crash', () => {
  const r = spawnSync(process.execPath, [hook], { input: 'not json', encoding: 'utf8' })
  assert.equal(r.status, 0)
})
