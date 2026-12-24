/**
 * Pattern rules for shell commands the hook guard inspects, beyond the generic destructive gate.
 * Writes into `.colony/` and `.git/` are handled by `shell-paths.ts`, which resolves paths.
 *
 * Honest limit, stated in the README too: these are TEXT patterns over the one command string the
 * host shows the hook. They catch the common ways a command destroys work or runs code it just
 * downloaded (find -delete, git checkout/restore, pipe to a shell, recursive chmod, interpreter
 * one-liners, git config keys that run programs). They are not a sandbox: a script file, an alias,
 * or a command assembled at run time is invisible here. Containment, not proof.
 */

import { splitSimple, words } from './shell-paths.js';

export interface BashFinding {
  decision: 'ask' | 'deny';
  reason: string;
}

interface Rule {
  name: string;
  pattern: RegExp;
  decision: 'ask' | 'deny';
  reason: string;
}

const RULES: Rule[] = [
  {
    name: 'colony hook subcommand run from a shell',
    pattern: /(?:cli\.js|colony(?:\.cmd|\.exe)?)["']?\s+hook\b/i,
    decision: 'deny',
    reason: 'the colony hook subcommands are called by the host, not from a shell tool; run from here they could write forged evidence or change the hook configuration',
  },
  {
    name: 'git config that changes how git runs code',
    pattern: /\bgit\s+(?:-c\s+\S+\s+)*config\b[^|;&]*(?:core\.hooksPath|core\.fsmonitor|core\.sshCommand|core\.editor|core\.pager|alias\.|credential\.helper|filter\.|diff\.external|receive\.denyCurrentBranch)/i,
    decision: 'deny',
    reason: 'git config of a key that makes git run a program (hooks, fsmonitor, aliases, filters) can hide code execution',
  },
  {
    name: 'git -c that makes git run a program',
    pattern: /\bgit\s+(?:\S+\s+)*-c\s+(?:core\.hooksPath|core\.fsmonitor|core\.sshCommand|core\.editor|core\.pager|alias\.|credential\.helper|filter\.|diff\.external)/i,
    decision: 'deny',
    reason: 'git -c with a key that makes git run a program can hide code execution',
  },
  {
    name: 'git config --global/--system',
    pattern: /\bgit\s+config\s+(?:--global|--system)\b/i,
    decision: 'ask',
    reason: 'a global or system git config change affects every repository',
  },
  {
    name: 'find -delete / -exec rm',
    pattern: /\bfind\b[^|;&]*(?:-delete\b|-exec\s+rm\b)/i,
    decision: 'ask',
    reason: 'find with -delete or -exec rm removes files in bulk',
  },
  {
    name: 'git discards working-tree changes',
    pattern: /\bgit\s+(?:checkout\s+(?:--|\.)|restore\s)/i,
    decision: 'ask',
    reason: 'git checkout --/git restore discards uncommitted work',
  },
  {
    name: 'download piped into a shell',
    pattern: /\b(?:curl|wget|iwr|invoke-webrequest)\b[^|;&]*\|\s*(?:ba|z|da|k)?sh\b|\b(?:curl|wget)\b[^|;&]*\|\s*(?:sudo\s+)?(?:node|python[0-9.]*|perl|ruby|pwsh|powershell)\b/i,
    decision: 'ask',
    reason: 'the command downloads code and runs it in one step',
  },
  {
    name: 'PowerShell recursive force delete',
    pattern: /\b(?:remove-item|ri|del)\b[^|;&]*-(?:recurse|force)\b[^|;&]*-(?:recurse|force)\b/i,
    decision: 'ask',
    reason: 'Remove-Item -Recurse -Force deletes a tree without confirmation',
  },
  {
    name: 'recursive permission change',
    pattern: /\b(?:chmod|chown|icacls)\b[^|;&]*(?:-R\b|\/t\b)/i,
    decision: 'ask',
    reason: 'a recursive permission change is hard to undo',
  },
  {
    name: 'interpreter one-liner that touches the filesystem',
    // node -e / python -c / perl -e / ruby -e whose code mentions writing or deleting
    pattern: /\b(?:node|python[0-9.]*|perl|ruby)\b[^|;&]*\s-(?:e|c)\b[^|;&]*(?:writeFile|rmSync|rm\(|unlink|rmdir|rmtree|remove\(|open\([^)]*['"]w|shutil|truncate)/i,
    decision: 'ask',
    reason: 'an inline script writes or deletes files; the guard cannot read what else it does',
  },
  {
    name: 'disk or device write',
    pattern: /\b(?:dd\s+[^|;&]*of=\/dev\/|mkfs\b|diskpart\b)/i,
    decision: 'deny',
    reason: 'the command writes to a raw disk or formats one',
  },
];

const COLONY_CLI = /(?:^|[\\/])(?:cli(?:\.js)?|colony(?:\.cmd|\.exe)?)$/i;
const RUNS_TEXT = /^(?:-c|-lc|-e|\/c|-command|eval|iex|invoke-expression)$/i;

/**
 * Colony commands that carry a decision of the user. Read as words, not with one pattern over the
 * whole text: that keeps a --reason from matching, and the time linear (a guard that runs into the
 * host's timeout does not stop the call).
 */
function colonyDecisions(command: string, depth = 0): BashFinding[] {
  const findings: BashFinding[] = [];
  for (const simple of splitSimple(command)) {
    // what an escaped quote or a command substitution leaves around a word
    const ws = words(simple).map((w) => (/\s/.test(w) ? w : w.replace(/[\\)`]+$/, '')));
    const cli = ws.findIndex((w) => COLONY_CLI.test(w));
    if (cli >= 0) {
      const args = ws.slice(cli + 1);
      if (args.includes('--accept-changes')) {
        findings.push({ decision: 'deny', reason: 'boot --accept-changes takes a state edited outside the colony as valid, so the agent must not run it: show the user what changed and let them run it in their own terminal' });
      }
      const hold = args.indexOf('hold');
      if (hold >= 0 && args.indexOf('release', hold) > hold) {
        findings.push({ decision: 'ask', reason: "releasing a hold is the user's decision; the colony cannot check that a person made it, so the guard asks" });
      }
    }
    if (depth < 3) {
      const runsText = ws.some((w) => RUNS_TEXT.test(w));
      for (const w of ws) if (/\s/.test(w) && w.length < simple.length && (runsText || /\$\(|`/.test(w))) findings.push(...colonyDecisions(w, depth + 1));
    }
  }
  return findings;
}

/** Findings of the Bash rules for one command string, worst first. */
export function scanBashCommand(command: string): BashFinding[] {
  const findings: BashFinding[] = colonyDecisions(command);
  for (const rule of RULES) {
    if (rule.pattern.test(command)) findings.push({ decision: rule.decision, reason: rule.reason });
  }
  return findings.sort((a, b) => (a.decision === b.decision ? 0 : a.decision === 'deny' ? -1 : 1));
}
