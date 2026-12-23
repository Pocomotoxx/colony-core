import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalizeSync, SafePathError } from '../safe-path.js';

/**
 * Does a shell command write to, move or delete anything inside the colony's protected
 * directories (`.colony/`, `.git/`), or the colony's own program files?
 *
 * The earlier check matched the literal text `> .colony/`; `./.colony/x`, an absolute path,
 * `src/../.colony/x`, `cd .colony && echo > x`, `dd of=`, `mv evil .colony` all slipped past it.
 * This one reads the command the way a shell would, roughly: it splits it into simple commands,
 * follows `cd`, expands `$PWD`, finds the targets of redirections and of the tools that write,
 * resolves every target against the working directory, and compares the RESOLVED path.
 *
 * Honest limit: it is a reading of text, not a sandbox. It does not run the shell, so it cannot
 * see variables it does not know, command substitution, aliases, globs, a script file's contents,
 * or a link that the same command creates. A symlink or junction that already exists is followed.
 */

const PROTECTED = new Set(['.colony', '.git']);

/** Where this colony runs from. Its hooks run these files, so whoever changes them changes the guard. */
const COLONY_ROOT = fileURLToPath(new URL('../../', import.meta.url));
/**
 * What runs, and what `start` builds it from. Not the whole folder: a project may lie inside it.
 */
const PROGRAM = new Set(['dist', 'rulesets', 'src', 'scripts', 'node_modules', 'package.json', 'tsconfig.json']);

/** Tools whose every argument is something they change or remove. */
const ALL_ARGS = new Set([
  'rm', 'rmdir', 'unlink', 'truncate', 'touch', 'chmod', 'chown', 'chgrp', 'mkdir', 'mkfifo', 'shred', 'mv', 'del', 'erase', 'rd', 'ren', 'move',
  'remove-item', 'ri', 'move-item', 'mi', 'rename-item', 'rni', 'new-item', 'ni', 'clear-content', 'clc', 'set-content', 'sc', 'add-content', 'ac', 'out-file',
]);
/** Tools that read their sources and write only the last argument (or `-t DIR`). */
const LAST_ARG = new Set(['cp', 'install', 'rsync', 'ln', 'copy', 'xcopy', 'copy-item', 'cpi', 'ditto']);

export interface ShellWrite {
  reason: string;
  /** `deny` for the colony's own state; `ask` for the host's settings file, which the user may want to edit through the model. */
  decision: 'deny' | 'ask';
}

/** Split on `;`, `&&`, `||`, `|`, `&` and newlines, outside quotes. */
export function splitSimple(command: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '|' || (ch === '&' && command[i + 1] !== '>' && command[i - 1] !== '>')) {
      if (current.trim()) parts.push(current);
      current = '';
      if ((ch === '|' || ch === '&') && command[i + 1] === ch) i++;
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts;
}

/** Whitespace-separated words with quotes removed. Redirection operators glued to a word stay in it. */
export function words(simple: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: string | null = null;
  let started = false;
  for (const ch of simple) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started || current) out.push(current);
      current = '';
      started = false;
      continue;
    }
    current += ch;
    started = true;
  }
  if (started || current) out.push(current);
  return out;
}

function expand(text: string, projectDir: string, cwd: string): string {
  const here = cwd.replace(/\\/g, '/');
  const project = projectDir.replace(/\\/g, '/');
  return text
    .replace(/\$\{PWD\}|\$PWD|\$\(pwd\)|`pwd`|%CD%|\$env:PWD|\$\(Get-Location\)|\$PSScriptRoot/gi, here)
    .replace(/\$\{?(?:CLAUDE_PROJECT_DIR|PROJECT_DIR)\}?/g, project);
}

/** Git Bash, Cygwin and WSL write C:\\x as /c/x, /cygdrive/c/x and /mnt/c/x; Node on Windows would read those as folders of the current drive. */
function hostPath(target: string): string {
  const p = target.replace(/\\/g, '/');
  return process.platform === 'win32' ? p.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?=\/|$)/i, '$1:/') : p;
}

/** `program` (the colony's own files), `.colony`, `.git`, or `settings` (the host's `.claude/settings.json` / `settings.local.json`, where the guard's hooks live). */
function protectedHit(target: string, cwd: string, projectDir: string, colonyRoot: string): string | null {
  if (!target || target.startsWith('-') && !target.includes('/')) return null;
  // A backslash is read as a separator on every platform: PowerShell accepts it on Linux and macOS too,
  // and for a guard the safe mistake is to see a separator where a shell sees an escape.
  const resolved = path.resolve(cwd, hostPath(target));
  // The path as written, and the path once the symlinks and junctions that exist are followed: a link that points
  // into .colony/ is that directory.
  const asWritten = hitIn(projectDir, resolved) ?? programHit(colonyRoot, projectDir, resolved);
  if (asWritten) return asWritten;
  try {
    const project = canonicalizeSync(projectDir);
    const real = canonicalizeSync(resolved);
    return hitIn(project, real) ?? programHit(canonicalizeSync(colonyRoot), project, real);
  } catch (err) {
    if (!(err instanceof SafePathError)) throw err;
    // the state of a path inside the project cannot be told (no permission, a loop of links): it is not judged by its name
    const rel = path.relative(projectDir, resolved);
    return rel.startsWith('..') || path.isAbsolute(rel) ? null : UNRESOLVED;
  }
}

/** The marker of a path inside the project whose state is unknown. */
const UNRESOLVED = 'unresolved';

/** Inside the project the colony's program is not special: that is someone developing the colony itself. */
function programHit(colonyRoot: string, projectDir: string, abs: string): string | null {
  const outside = (rel: string) => rel.startsWith('..') || path.isAbsolute(rel);
  if (!outside(path.relative(projectDir, abs))) return null;
  const rel = path.relative(colonyRoot, abs);
  if (outside(rel)) return null;
  return rel === '' || PROGRAM.has(rel.split(path.sep)[0].toLowerCase()) ? 'program' : null;
}

function hitIn(root: string, abs: string): string | null {
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const segments = rel.split(path.sep).map((s) => s.toLowerCase());
  if (PROTECTED.has(segments[0])) return segments[0];
  if (segments[0] === '.claude' && segments.length >= 2 && /^settings(?:\.local)?\.json$/.test(segments[1])) return 'settings';
  return null;
}

function toolName(word: string): string {
  const base = word.replace(/\\/g, '/').split('/').pop() ?? word;
  return base.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
}

/** Targets of redirections in a list of words: `> f`, `>> f`, `>f`, `2>f`, `&>f`. */
export function redirectTargets(ws: string[]): string[] {
  const targets: string[] = [];
  for (let i = 0; i < ws.length; i++) {
    const m = ws[i].match(/^(?:\d|&)?>>?\|?(.*)$/);
    if (!m) continue;
    if (m[1]) targets.push(m[1]);
    else if (ws[i + 1] !== undefined) targets.push(ws[i + 1]);
  }
  return targets;
}

/** The first protected-path write found in `command`, or null. */
/**
 * `projectDirInput` is the project (what is protected); `cwdInput` is where the command runs (what relative paths are
 * resolved against). They differ when the host is in a subdirectory.
 */
export function findProtectedWrite(command: string, projectDirInput: string, cwdInput: string = projectDirInput, colonyRootInput: string = COLONY_ROOT): ShellWrite | null {
  const projectDir = path.resolve(projectDirInput);
  const colonyRoot = path.resolve(colonyRootInput);
  let cwd = path.resolve(cwdInput);
  const text = expand(command, projectDir, cwd);

  for (const simple of splitSimple(text)) {
    const ws = words(simple);
    if (ws.length === 0) continue;
    const hit = (target: string): ShellWrite | null => {
      const top = protectedHit(target, cwd, projectDir, colonyRoot);
      if (!top) return null;
      if (top === UNRESOLVED) return { decision: 'ask', reason: 'the command changes a path inside the project whose state the guard cannot tell (no permission to look, or a loop of links); the user decides' };
      if (top === 'program') return { decision: 'deny', reason: "the command changes the colony's own program files, which the guard runs from; the user changes or updates them" };
      if (top === 'settings') return { decision: 'ask', reason: "the command changes the host's settings file (.claude/settings*.json), which holds the guard's hooks" };
      return { decision: 'deny', reason: top === '.colony' ? "the command changes something inside .colony/; the colony's state and rule files change only through colony commands" : 'the command changes something inside .git/' };
    };

    // redirections apply to any command
    for (const target of redirectTargets(ws)) {
      const found = hit(target);
      if (found) return found;
    }

    const tool = toolName(ws[0]);
    const args = ws.slice(1).filter((w) => !/^(?:\d|&)?>>?\|?/.test(w));
    // the word after a bare redirection operator is the target, not an argument
    const plain = args.filter((w, i) => !(i > 0 && /^(?:\d|&)?>>?\|?$/.test(args[i - 1] ?? '')));
    const operands = plain.filter((w) => !w.startsWith('-') || w.includes('/') || w.includes('\\'));

    if (tool === 'cd' || tool === 'pushd' || tool === 'set-location' || tool === 'sl' || tool === 'chdir') {
      if (operands[0]) cwd = path.resolve(cwd, hostPath(operands[0]));
      continue;
    }

    if (ALL_ARGS.has(tool)) {
      for (const a of operands) {
        const found = hit(a);
        if (found) return found;
      }
    } else if (LAST_ARG.has(tool)) {
      const tIndex = plain.findIndex((w) => w === '-t' || w === '--target-directory');
      const target = tIndex >= 0 ? plain[tIndex + 1] : operands[operands.length - 1];
      const found = target ? hit(target) : null;
      if (found) return found;
    } else if (tool === 'tee') {
      for (const a of operands) {
        const found = hit(a);
        if (found) return found;
      }
    } else if (tool === 'sed' && plain.some((w) => /^-[a-zA-Z]*i/.test(w) || w === '--in-place' || w.startsWith('--in-place='))) {
      for (const a of operands) {
        const found = hit(a);
        if (found) return found;
      }
    } else if (tool === 'dd') {
      for (const w of plain) {
        if (w.startsWith('of=')) {
          const found = hit(w.slice(3));
          if (found) return found;
        }
      }
    } else if (['python', 'python3', 'node', 'perl', 'ruby', 'bash', 'sh', 'zsh', 'pwsh', 'powershell', 'cmd'].includes(tool) || /^python[0-9.]+$/.test(tool)) {
      // inline code that names a protected directory: refuse, the code can do anything with it
      const inline = plain.some((w) => w === '-c' || w === '-e' || w === '-Command' || w === '-command' || w === '/c' || w === '-lc');
      if (inline && /(?:^|[\s'"/\\])\.(?:colony|git)(?:[\s'"/\\]|$)/i.test(simple)) {
        return { decision: 'deny', reason: 'an inline script names .colony/ or .git/; the guard cannot read what it does there' };
      }
    }
  }
  return null;
}
