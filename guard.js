/**
 * Detect direct Julia invocations in shell commands.
 *
 * This is intentionally a detector for the common shell entry points, not a
 * shell interpreter: it splits commands at shell control operators, respects
 * quotes, unwraps common launchers, and looks at the executable name. It also
 * inspects `-c` scripts passed to shells and command substitutions.
 */

const SHELL_KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi',
  'for', 'while', 'until', 'do', 'done',
  'case', 'esac', 'in', 'select', 'function',
  '{', '}', '!',
])

const SHELL_INTERPRETERS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish',
  'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe',
])

const JULIA_EXECUTABLE = /^(?:julia(?:\.(?:exe|cmd|bat))?|julia-.+)$/i

const WRAPPERS = {
  env: { valueOptions: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'], assignments: true },
  command: { valueOptions: [], assignments: false, commandLookup: true },
  exec: { valueOptions: ['-a'], assignments: false },
  nohup: { valueOptions: [], assignments: false },
  time: { valueOptions: ['-f', '-o', '--format', '--output'], assignments: false },
  nice: { valueOptions: ['-n', '--adjustment'], assignments: false },
  stdbuf: { valueOptions: ['-i', '-o', '-e', '--input', '--output', '--error'], assignments: false },
  timeout: { valueOptions: ['-s', '--signal', '-k', '--kill-after'], assignments: false, positional: 1 },
  xargs: {
    valueOptions: [
      '-a', '-d', '-E', '-I', '-L', '-l', '-n', '-P', '-s',
      '--arg-file', '--delimiter', '--eof', '--replace', '--max-lines',
      '--max-args', '--max-procs', '--max-chars',
    ],
    assignments: false,
  },
  watch: { valueOptions: ['-n', '--interval'], assignments: false },
  setsid: { valueOptions: [], assignments: false },
  sudo: {
    valueOptions: [
      '-u', '-g', '-C', '-h', '-p', '-r', '-t', '-U', '-T',
      '--user', '--group', '--close-from', '--host', '--prompt',
      '--role', '--type', '--other-user', '--command-timeout',
    ],
    assignments: true,
  },
  doas: { valueOptions: ['-u', '-C'], assignments: true },
  unbuffer: { valueOptions: [], assignments: false },
  chroot: { valueOptions: [], assignments: false, positional: 1 },
}

function executableBase(word) {
  return word.replace(/\\/g, '/').split('/').pop().toLowerCase()
}

function isJuliaExecutable(word) {
  return JULIA_EXECUTABLE.test(executableBase(word))
}

function isAssignment(word) {
  return /^[A-Za-z_][A-Za-z0-9_]*(?:\+)?=/.test(word)
}

function isStandaloneRedirection(word) {
  return /^(?:\d*)(?:&>>?|>>?|<<?|<>|>\||>&|<&)$/.test(word)
}

function isRedirection(word) {
  return /^(?:\d*)(?:&>>?|>>?|<<?|<>|>\||>&|<&)/.test(word)
}

/**
 * Remove heredoc bodies before command detection. The body of a quoted heredoc
 * (the common `cat <<'EOF'` / `julia <<'JL'` form) is data, not a command line;
 * keeping it would misread prose inside it as executable commands.
 */
function stripHeredocs(text) {
  let result = ''
  let quote = null
  let i = 0

  while (i < text.length) {
    const ch = text[i]
    if (quote === "'") {
      result += ch
      if (ch === "'") quote = null
      i += 1
      continue
    }
    if (ch === '\\') {
      result += text.slice(i, Math.min(i + 2, text.length))
      i += 2
      continue
    }
    if (quote === '"') {
      result += ch
      if (ch === '"') quote = null
      i += 1
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      result += ch
      i += 1
      continue
    }
    if (ch === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      let j = i + 2
      let tabs = false
      if (text[j] === '-') {
        tabs = true
        j += 1
      }
      while (text[j] === ' ' || text[j] === '\t') j += 1

      let delimiter = ''
      while (j < text.length && !/[\s;&|()<>]/.test(text[j])) {
        if (text[j] === "'" || text[j] === '"') {
          const delimiterQuote = text[j]
          j += 1
          while (j < text.length && text[j] !== delimiterQuote) {
            if (text[j] === '\\' && delimiterQuote === '"' && j + 1 < text.length) {
              delimiter += text[j + 1]
              j += 2
            } else {
              delimiter += text[j]
              j += 1
            }
          }
          if (j < text.length) j += 1
          continue
        }
        if (text[j] === '\\' && j + 1 < text.length) {
          delimiter += text[j + 1]
          j += 2
          continue
        }
        delimiter += text[j]
        j += 1
      }

      result += text.slice(i, j)
      i = j
      while (i < text.length && text[i] !== '\n') {
        result += text[i]
        i += 1
      }
      if (i < text.length) {
        result += '\n'
        i += 1
      }
      if (delimiter === '') continue

      while (i < text.length) {
        let lineEnd = i
        while (lineEnd < text.length && text[lineEnd] !== '\n') lineEnd += 1
        const line = text.slice(i, lineEnd)
        i = lineEnd < text.length ? lineEnd + 1 : lineEnd
        if (line === delimiter || (tabs && line.replace(/^\t+/, '') === delimiter)) break
      }
      continue
    }
    result += ch
    i += 1
  }

  return result
}

/**
 * Split a shell command into simple commands. Quoted text stays inside one
 * word; shell control operators and newlines end a command. Redirections stay
 * words so the command before `2>&1` remains visible.
 */
function tokenizeCommands(text) {
  const commands = []
  let words = []
  let word = ''
  let inWord = false
  let i = 0

  const pushWord = () => {
    if (inWord) {
      words.push(word)
      word = ''
      inWord = false
    }
  }
  const endCommand = () => {
    pushWord()
    if (words.length > 0) {
      commands.push(words)
      words = []
    }
  }

  while (i < text.length) {
    const ch = text[i]

    if (ch === '\n') {
      endCommand()
      i += 1
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      pushWord()
      i += 1
      continue
    }
    if (ch === '#' && !inWord) {
      while (i < text.length && text[i] !== '\n') i += 1
      continue
    }
    if (ch === '$' && (text[i + 1] === "'" || text[i + 1] === '"')) {
      // ANSI-C and locale quoting: the `$` prefixes the string, not its value.
      i += 1
      continue
    }
    if (ch === "'") {
      inWord = true
      i += 1
      while (i < text.length && text[i] !== "'") {
        word += text[i]
        i += 1
      }
      if (i < text.length) i += 1
      continue
    }
    if (ch === '"') {
      inWord = true
      i += 1
      while (i < text.length) {
        if (text[i] === '\\' && i + 1 < text.length) {
          word += text[i + 1]
          i += 2
          continue
        }
        if (text[i] === '"') {
          i += 1
          break
        }
        word += text[i]
        i += 1
      }
      continue
    }
    if (ch === '\\') {
      if (text[i + 1] === '\n') {
        i += 2
        continue
      }
      if (i + 1 < text.length) {
        word += text[i + 1]
        inWord = true
        i += 2
        continue
      }
      i += 1
      continue
    }
    if (ch === ';') {
      endCommand()
      i += text[i + 1] === ';' ? 2 : 1
      continue
    }
    if (ch === '|') {
      endCommand()
      i += text[i + 1] === '|' ? 2 : 1
      continue
    }
    if (ch === '(' || ch === ')') {
      endCommand()
      i += 1
      continue
    }
    if (ch === '&') {
      if (text[i + 1] === '&') {
        endCommand()
        i += 2
        continue
      }
      // Keep redirections such as `2>&1` and `&>file` inside the word. A
      // standalone `&` still runs the command in the background.
      if (
        word.endsWith('>')
        || word.endsWith('<')
        || (text[i + 1] === '>' && (word === '' || /^\d+$/.test(word)))
      ) {
        word += '&'
        inWord = true
        i += 1
        continue
      }
      endCommand()
      i += 1
      continue
    }

    word += ch
    inWord = true
    i += 1
  }

  endCommand()
  return commands
}

/** Read the body of `$(...)` starting at `$`, respecting nested parens and quotes. */
function readDollarParen(text, start) {
  let depth = 1
  let i = start + 2
  let quote = null

  while (i < text.length) {
    const ch = text[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      i += 1
      continue
    }
    if (ch === '\\' && quote !== "'") {
      i += 2
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = null
      i += 1
      continue
    }
    if (ch === "'") {
      quote = "'"
      i += 1
      continue
    }
    if (ch === '"') {
      quote = '"'
      i += 1
      continue
    }
    if (ch === '(') {
      depth += 1
      i += 1
      continue
    }
    if (ch === ')') {
      depth -= 1
      if (depth === 0) return { content: text.slice(start + 2, i), end: i + 1 }
      i += 1
      continue
    }
    i += 1
  }
  return undefined
}

/** Read the body of a backtick substitution starting at the opening backtick. */
function readBacktick(text, start) {
  let i = start + 1
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2
      continue
    }
    if (text[i] === '`') {
      return { content: text.slice(start + 1, i), end: i + 1 }
    }
    i += 1
  }
  return undefined
}

/** Extract `$(...)` and backtick substitutions, including ones inside double quotes. */
function extractCommandSubstitutions(text) {
  const substitutions = []
  let i = 0
  let quote = null

  while (i < text.length) {
    const ch = text[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      i += 1
      continue
    }
    if (ch === '\\' && quote !== "'") {
      i += 2
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
        i += 1
        continue
      }
      if (ch === '$' && text[i + 1] === '(') {
        const substitution = readDollarParen(text, i)
        if (substitution !== undefined) {
          substitutions.push(substitution.content)
          i = substitution.end
          continue
        }
      }
      if (ch === '`') {
        const substitution = readBacktick(text, i)
        if (substitution !== undefined) {
          substitutions.push(substitution.content)
          i = substitution.end
          continue
        }
      }
      i += 1
      continue
    }
    if (ch === "'") {
      quote = "'"
      i += 1
      continue
    }
    if (ch === '"') {
      quote = '"'
      i += 1
      continue
    }
    if (ch === '$' && text[i + 1] === '(') {
      const substitution = readDollarParen(text, i)
      if (substitution !== undefined) {
        substitutions.push(substitution.content)
        i = substitution.end
        continue
      }
    }
    if (ch === '`') {
      const substitution = readBacktick(text, i)
      if (substitution !== undefined) {
        substitutions.push(substitution.content)
        i = substitution.end
        continue
      }
    }
    i += 1
  }

  return substitutions
}

/** Find the inline script passed to a shell interpreter with `-c` or equivalent. */
function inlineShellScript(base, args) {
  if (base === 'sh' || base === 'bash' || base === 'zsh' || base === 'dash' || base === 'ksh' || base === 'fish') {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]
      if (arg === '--') return undefined
      if (arg === '-o' || arg === '+o') {
        i += 1
        continue
      }
      if (arg === '-c' || /^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) return args[i + 1]
    }
    return undefined
  }

  if (base === 'pwsh' || base === 'pwsh.exe' || base === 'powershell' || base === 'powershell.exe') {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i].toLowerCase()
      if (arg === '-command' || arg === '-c') return args[i + 1]
      if (arg === '-file' || arg === '-f') return undefined
    }
    return undefined
  }

  if (base === 'cmd' || base === 'cmd.exe') {
    const index = args.findIndex((arg) => /^\/[ck]$/i.test(arg))
    return index >= 0 ? args.slice(index + 1).join(' ') : undefined
  }

  return undefined
}

/** Remove wrapper options/prefixes and return the remaining command words. */
function unwrap(base, args) {
  const spec = WRAPPERS[base]
  if (spec === undefined) return undefined

  if (spec.commandLookup && args[0] !== undefined && /^-[vV]$/.test(args[0])) return []

  let i = 0
  while (i < args.length) {
    const arg = args[i]
    if (arg === '--') {
      i += 1
      break
    }
    if (!arg.startsWith('-') || arg === '-') break
    i += spec.valueOptions.includes(arg) ? 2 : 1
  }
  if (spec.assignments) {
    while (i < args.length && isAssignment(args[i])) i += 1
  }
  if (spec.positional !== undefined) {
    i += Math.min(spec.positional, Math.max(0, args.length - i))
  }
  return args.slice(i)
}

function analyzeCommand(words, depth) {
  let i = 0
  let skipTarget = false
  while (i < words.length) {
    const word = words[i]
    if (skipTarget) {
      skipTarget = false
      i += 1
      continue
    }
    if (isStandaloneRedirection(word)) {
      skipTarget = true
      i += 1
      continue
    }
    if (isRedirection(word) || isAssignment(word) || SHELL_KEYWORDS.has(word)) {
      i += 1
      continue
    }
    break
  }
  if (i >= words.length) return false
  return analyzeExecutable(words[i], words.slice(i + 1), depth)
}

function analyzeExecutable(word, args, depth) {
  const base = executableBase(word)
  if (isJuliaExecutable(word)) return true

  if (SHELL_INTERPRETERS.has(base)) {
    const script = inlineShellScript(base, args)
    return script !== undefined && detect(script, depth + 1)
  }

  if (base === 'eval') {
    const script = args.filter((arg) => arg !== '--').join(' ')
    return script !== '' && detect(script, depth + 1)
  }

  if (base === 'watch') {
    const rest = unwrap(base, args)
    return rest !== undefined && rest.length > 0 && detect(rest.join(' '), depth + 1)
  }

  const rest = unwrap(base, args)
  if (rest === undefined) return false
  return analyzeCommand(rest, depth)
}

function detect(command, depth) {
  if (depth > 8 || typeof command !== 'string' || command.trim() === '') return false
  command = stripHeredocs(command)
  for (const substitution of extractCommandSubstitutions(command)) {
    if (detect(substitution, depth + 1)) return true
  }
  for (const words of tokenizeCommands(command)) {
    if (analyzeCommand(words, depth)) return true
  }
  return false
}

/**
 * Return true when `command` contains a direct invocation of Julia in a known
 * shell form (including common wrappers, nested shell `-c` scripts, and
 * command substitutions). It deliberately does not execute anything.
 */
export function isDirectJuliaCall(command) {
  return detect(command, 0)
}

/**
 * Build the model-facing denial for an intercepted shell Julia call.
 * @param {string | undefined} projectRoot nearest Julia project root, when known
 */
export function juliaGuardMessage(projectRoot) {
  const session = projectRoot
    ? `mcp__kaimon__start_session(project_path=${JSON.stringify(projectRoot)})`
    : 'mcp__kaimon__start_session(project_path="<absolute project path>")'
  return [
    'All Julia calls will be intercepted. Use the Kaimon tools instead of invoking `julia` from bash or PowerShell.',
    `Start or reuse a session with \`${session}\`, then run the code with \`mcp__kaimon__ex\` or \`mcp__kaimon__run_tests\`.`,
    'If you need to test on a fresh Julia session, use `mcp__kaimon__manage_repl(command="restart", session="<key>")`. Restart clears Julia state and preserves the session key.',
    'If an `ex` call promotes to a background job, wait with `mcp__kaimon__check_eval(eval_id="<id>", timeout=<seconds>)` instead of polling; the default wait is 30s and the maximum is 600s.',
    'Do not retry the shell command. If the Kaimon tools fail, report the error instead of falling back to a shell `julia` process.',
  ].join('\n')
}
