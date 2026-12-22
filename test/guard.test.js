import assert from 'node:assert/strict'
import test from 'node:test'

import { isDirectJuliaCall, juliaGuardMessage } from '../guard.js'

const directCalls = [
  'julia --project=. test.jl',
  '/Users/david/.julia/juliaup/julia-1.13.0+0.aarch64.apple.darwin14/Julia-1.13.app/Contents/Resources/julia/bin/julia --startup-file=no -e "println(1)"',
  'cd /work && JULIA_DEPOT_PATH="/a:/b" JULIA=/work/julia julia --project=. test.jl',
  'benchmark/sysimage/julia-print3d --startup-file=no test.jl',
  'julia.exe --version',
  'env FOO=1 julia -e "println(1)"',
  'timeout 60 julia x.jl',
  'command julia',
  'nohup julia x.jl >/tmp/out 2>&1 &',
  'nohup env FOO=1 julia x.jl >/tmp/out 2>&1 &',
  'sudo -u me env FOO=1 julia x.jl',
  'xargs -n 1 julia < files.txt',
  "watch -n 1 'julia x.jl'",
  'eval "julia x.jl"',
  "bash -lc 'julia --project=. test.jl'",
  "bash -c $'julia --project=. test.jl'",
  "sh -c 'timeout 10 julia'",
  'pwsh -Command "julia --version"',
  'cmd /c julia --version',
  'echo $(julia -e "1+1")',
  'echo "$(julia -e \'1+1\')"',
  "julia <<'JL'\nprintln(1)\nJL",
  '2>&1 julia x.jl',
  '>out julia x.jl',
  'for i in 1 2; do julia -e "println($i)"; done',
  'if true; then julia -e 1; fi',
  'julia # comment',
]

const nonCalls = [
  'echo "julia"',
  'grep -rn "julia" src',
  'grep -E "julia|python" file',
  'ls julia',
  'which julia',
  'command -v julia',
  'juliaup status',
  "bash -c 'echo julia'",
  "python -c 'print(\"julia\")'",
  'make -C . test',
  'npm test',
  'bash script.sh',
  'echo \'$(julia -e 1)\'',
  "cat > out.txt <<'EOF'\njulia is a language\nEOF",
  "cat <<'EOF'\n$(julia -e 1)\nEOF",
  'cd x && git status',
  'echo foo#julia',
  'echo "foo \\"julia\\""',
]

for (const command of directCalls) {
  test(`detects direct Julia invocation: ${JSON.stringify(command).slice(0, 70)}`, () => {
    assert.equal(isDirectJuliaCall(command), true)
  })
}

for (const command of nonCalls) {
  test(`does not intercept: ${JSON.stringify(command).slice(0, 70)}`, () => {
    assert.equal(isDirectJuliaCall(command), false)
  })
}

test('builds a corrective message with the restart path', () => {
  const message = juliaGuardMessage('/work/project')
  assert.match(message, /All Julia calls will be intercepted/)
  assert.match(message, /start_session\(project_path="\/work\/project"\)/)
  assert.match(message, /mcp__kaimon__ex/)
  assert.match(message, /fresh Julia session/)
  assert.match(message, /manage_repl\(command="restart"/)
  assert.match(message, /preserves the session key/)
  assert.match(message, /check_eval\(eval_id="<id>", timeout=<seconds>\)/)
  assert.match(message, /default wait is 30s/)
})
