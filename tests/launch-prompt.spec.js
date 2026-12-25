// @ts-check
// Unit tests for lib/launch-prompt.js (#360): finding the PROMPT a launch command
// carries as a positional argument, so a resume does not submit it a second time.

const { test, expect } = require('@playwright/test');
const { withoutLaunchPrompt } = require('../lib/launch-prompt');
const agents = require('../lib/agents');

const grammar = agents.launchGrammar('claude');
const isClaude = (t) => agents.commandLaunches('claude', t);
const strip = (c) => withoutLaunchPrompt(c, grammar, isClaude);

test.describe('withoutLaunchPrompt (#360)', () => {
  test('the reported shape: a quoted prompt after a BARE flag is removed', () => {
    expect(strip('claude --dangerously-skip-permissions "Read C:/temp/bh.md in full, then execute it. Do not stop to ask."'))
      .toBe('claude --dangerously-skip-permissions');
    expect(strip("claude 'do the thing'")).toBe('claude');
    expect(strip('claude hello')).toBe('claude');
    // Escaped quotes inside the prompt do not end it early.
    expect(strip('claude -c "say \\"hi\\" twice" --verbose')).toBe('claude -c --verbose');
  });

  test('a value-taking flag keeps its value, quoted or not', () => {
    expect(strip('claude --model opus "go"')).toBe('claude --model opus');
    expect(strip('claude --append-system-prompt "be terse" --verbose')).toBe('claude --append-system-prompt "be terse" --verbose');
    expect(strip('claude --permission-mode=plan "go"')).toBe('claude --permission-mode=plan');
    expect(strip('claude --resume abc "go"')).toBe('claude --resume abc');
  });

  test('an UNKNOWN flag is assumed to take a value - the safe direction', () => {
    // Guessing "bare" would strip a real value and break the launch; guessing "value"
    // at worst leaves today's behaviour (the prompt resubmitted).
    expect(strip('claude --some-future-flag "x"')).toBe('claude --some-future-flag "x"');
    expect(strip('claude -rf "x"')).toBe('claude -rf "x"');
  });

  test('a variadic flag consumes every following non-flag word, as commander does', () => {
    expect(strip('claude --add-dir C:/a C:/b')).toBe('claude --add-dir C:/a C:/b');
    expect(strip('claude --add-dir C:/a --verbose "go"')).toBe('claude --add-dir C:/a --verbose');
  });

  test('`--` makes everything after it positional', () => {
    expect(strip('claude --verbose -- "--not-a-flag"')).toBe('claude --verbose --');
  });

  test('words outside claude\'s own argv are never touched', () => {
    expect(strip('cd "C:/my dir" && claude "go"')).toBe('cd "C:/my dir" && claude');
    expect(strip('claude "go" && echo done')).toBe('claude && echo done');
    expect(strip('C:/tools/claude.exe "go"')).toBe('C:/tools/claude.exe');
    expect(strip('FOO=1 npx claude "go"')).toBe('FOO=1 npx claude');
  });

  test('only a program word in COMMAND POSITION is the launch', () => {
    // A path argument ending in "claude" is not the program: the first cut stripped
    // `pull` here, which broke git and so the launch behind it.
    expect(strip('git -C ~/work/claude pull --ff-only && claude "go"')).toBe('git -C ~/work/claude pull --ff-only && claude');
    expect(strip('echo claude "go"')).toBe('echo claude "go"');
  });

  test('SECURITY: anything not read exactly as bash reads it is left whole', () => {
    // Each of these, split naively, would turn inert text into a command that RUNS
    // (review of the first cut reproduced the first two in bash). Unchanged = safe.
    const whole = [
      'claude "fix the bug" # notes; echo hi > PWNED',
      // ...and one with NO other refused character, so the `#` rule alone holds it.
      'claude "go" # notes; touch PWNED',
      // Bash splits on space/tab only: other whitespace must not become a separator.
      'claude "go" --verbose',
      'claude "go"\r--model x',
      // cmd.exe as the configured shell: `^` escapes, `%` expands.
      'claude "go" ^& echo PWNED',
      'claude "50%" --verbose',
      "claude $'a\\' ; echo hi > PWNED ; \\'' #'",
      'claude $CLAUDE_FLAGS "go"',
      'claude `cat flags` "go"',
      'claude $(cat flags) "go"',
      'claude "a $(echo ")" b"',
      'claude "cost $5"',
      '(claude "go")',
      'claude {a,b} "go"',
      'claude "go" > out.log',
      'claude "go">out.log',
      'claude < in.txt "go"',
      'claude \\\n--model opus "go"',
    ];
    for (const c of whole) expect(strip(c), c).toBe(c);
  });

  test('#736: a prompt read from a file, "$(cat <path>)", is removed like any other', () => {
    const prompts = ['"$(cat C:/temp/brief.txt)"', '"$(cat /c/dev/x-1/brief.md)"', '"$(cat ~/b.md)"', '"$(< C:/temp/b.md)"',
      '"$(cat \'C:/my docs/b.md\')"', '"$(cat "C:/my docs/b.md")"', '"$(cat C:\\temp\\b.md)"', '"Do this: $(cat a.md) and stop."',
      '"$(cat $HOME/b.md)"', '"$(cat "${TEMP}/my docs/b.md")"', "\"$(cat 'case')\""];
    for (const p of prompts) {
      expect(strip(`claude --model opus ${p} --verbose`), p).toBe('claude --model opus --verbose');
      expect(strip(`claude ${p} && echo done`), p).toBe('claude && echo done');
    }
    // As a flag's value it is not the prompt.
    expect(strip('claude --append-system-prompt "$(cat a.md)" "go"')).toBe('claude --append-system-prompt "$(cat a.md)"');
  });

  test('#736 SECURITY: any other substitution is still left whole', () => {
    const whole = [
      // The first `)` does NOT end this one: read as if it did, `touch PWNED` would leave its quotes and run.
      'claude "$(case x in a) echo "; touch PWNED; " ;; esac)"',
      'claude "$(cat a.md; case x in a) echo "; touch PWNED; " ;; esac)"',
      'claude "$(cat $(case x in a) echo "; touch PWNED; " ;; esac))"',
      'claude "$(cat a.md # ")"; touch PWNED; ")"',
      // bash 4.4 reads a lone `case` as the keyword even here, as an ARGUMENT.
      'claude --verbose "$(cat case x in a) echo "; touch PWNED; " ;; esac)"',
      'claude "$(cat a.md case x in a) echo "; touch PWNED; " ;; esac)"',
      'claude "$(< case x in a) echo "; touch PWNED; " ;; esac)"',
      'claude "$(cat case)"', 'claude "$(<.case ) in a) z; touch PWNED"', 'claude "$(cat ./case )"', 'claude "$(cat a.md b.md)"',
      'claude "$(cat a.md | head)"', 'claude "$(cat a.md > b)"', 'claude "$(cat a.md & calc)"',
      'claude "$(cat \\) b)"', 'claude "$(cat "a)" b)"', 'claude "$(cat ${HOME:-x}/b.md)"', 'claude "$(cat $(pwd)/b.md)"', 'claude "$(cat %TEMP%/b.md)"',
      'claude "$(cat a.md) `id`"', 'claude "$(cat a.md"', 'claude "$(cat)"', 'claude "$((1+1))"', 'claude $(cat a.md)',
    ];
    for (const c of whole) expect(strip(c), c).toBe(c);
  });

  test('nothing to strip, or nothing safe to parse, returns the command unchanged', () => {
    expect(strip('claude --dangerously-skip-permissions')).toBe('claude --dangerously-skip-permissions');
    expect(strip('claude "unbalanced')).toBe('claude "unbalanced');
    expect(strip('echo "hi"')).toBe('echo "hi"');
    expect(strip('')).toBe('');
    // No declared grammar: never strip (never apply Claude's grammar to another agent).
    expect(withoutLaunchPrompt('claude "go"', null, isClaude)).toBe('claude "go"');
    expect(agents.launchGrammar('codex')).toBeNull();
    expect(agents.launchGrammar(null)).toBeNull();
  });
});
