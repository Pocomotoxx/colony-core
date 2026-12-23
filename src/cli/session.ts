import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeFileAtomic } from '../atomic-write.js';
import { safeGitText } from '../safe-git.js';
import { resolveInside, SafePathError } from '../safe-path.js';
import { ColonyHub } from '../colony-hub.js';
import { VectorCodex } from '../memory/vector-codex.js';
import { FileVectorStore } from '../memory/file-vector-store.js';
import { BUILTIN_AGENT_PROFILES } from '../agents/agent-profiles.js';
import type { SerializedProposal } from '../consensus/consensus-engine.js';
import type { Claim } from '../coordination/claim-ledger.js';
import { AuditLog } from '../audit-log.js';
import type { AuditAnchor, AuditEntry } from '../audit-log.js';
import type { RouterState } from '../neural/moe-router.js';
import type { ColonyMember, ColonyTask } from '../types.js';
import { DEFAULT_MANIFEST, DEFAULT_RULES } from './default-rules.js';
import { errorCode, errorMessage } from '../errors.js';

export const STATE_DIR = '.colony';
const RULES_DIR = 'rules';
const MANIFEST_FILE = 'manifest.json';
const LEDGER_FILE = 'ledger.json';
const AUDIT_FILE = 'audit.jsonl';
const MEMORY_FILE = 'memory.json';
const BOOT_FILE = 'boot.json';
const INTEGRITY_FILE = 'integrity.json';

export type BootStatus = 'LOADED' | 'UNVERIFIABLE' | 'BLOCKED';

/**
 * What the colony wrote at its last save: the hash of the ledger file and the head of the audit
 * log. The next command compares them with what it finds, so a ledger edited by hand (a task set
 * to completed, a quality set to 1) is noticed instead of believed.
 * Honest limit: the record is not signed. Someone who can edit the ledger AND this file defeats the
 * check; it catches accidental edits, an agent's direct edit, and a ledger that does not match the
 * audit log, not a determined attacker with write access to the whole directory.
 */
interface IntegrityRecord {
  v: 1;
  ledger: string;
  audit: AuditAnchor;
  savedAt: number;
}

export interface OpenOptions {
  /** Take the ledger as it is now, after the user reviewed an outside change (`colony boot --accept-changes`). */
  acceptExternalChanges?: boolean;
}

interface LedgerFile {
  version: 1;
  members: ColonyMember[];
  tasks: ColonyTask[];
  proposals: SerializedProposal[];
  /** Absent in ledgers written before claims existed. */
  claims?: Claim[];
  /** What the router learned; absent in older ledgers. */
  router?: RouterState;
}

export interface BootRecord {
  status: BootStatus;
  revision: string; // commit SHA or 'unknown'
  dirty: boolean | null;
  bootedAt: number;
  evidence: Array<{ path: string; sha256: string; bytes: number }>;
  rules: Array<{ path: string; sha256: string; bytes: number }>;
  problems: string[];
  /** Things that do not block but are worth knowing (for example a missing integrity record). */
  notes?: string[];
  /** Mandatory rules that differ from the ones the previous boot recorded. */
  ruleChanges?: RuleChange[];
  /** An integrity record exists since this boot (or an earlier one). If it is gone later, something deleted it. */
  integrityRecord?: boolean;
  /** Head of the audit log when this boot finished; the next boot checks the log still holds it. */
  audit?: AuditAnchor;
}

export interface RuleChange {
  path: string;
  change: 'changed' | 'added' | 'removed';
}

export interface LoadedRule {
  path: string;
  sha256: string;
  bytes: number;
  text: string;
}

/**
 * Load the mandatory rule files listed in `.colony/rules/manifest.json`.
 * Any missing, unreadable or out-of-directory entry is reported as a problem; nothing is skipped silently.
 */
export async function loadRules(dir: string): Promise<{ rules: LoadedRule[]; problems: string[] }> {
  const rulesDir = path.join(dir, STATE_DIR, RULES_DIR);
  const rules: LoadedRule[] = [];
  const problems: string[] = [];

  let mandatory: unknown;
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(rulesDir, MANIFEST_FILE), 'utf-8'));
    mandatory = manifest?.mandatory;
  } catch (err) {
    return { rules, problems: [`${RULES_DIR}/${MANIFEST_FILE}: ${errorMessage(err)}`] };
  }
  if (!Array.isArray(mandatory) || mandatory.some((m) => typeof m !== 'string')) {
    return { rules, problems: [`${RULES_DIR}/${MANIFEST_FILE}: 'mandatory' must be an array of file names`] };
  }
  if (mandatory.length === 0) {
    return { rules, problems: [`${RULES_DIR}/${MANIFEST_FILE}: 'mandatory' lists no rule file; binding rules need at least one`] };
  }

  for (const name of mandatory as string[]) {
    let full: string;
    try {
      full = (await resolveInside(rulesDir, name)).resolved;
    } catch (err) {
      if (!(err instanceof SafePathError)) throw err;
      problems.push(`${name}: ${errorCode(err) === 'OUTSIDE' ? 'outside the rules directory' : errorMessage(err)}`);
      continue;
    }
    try {
      const text = await fs.readFile(full, 'utf-8');
      if (!text.trim()) {
        problems.push(`${name}: empty rule file`);
        continue;
      }
      rules.push({ path: `${STATE_DIR}/${RULES_DIR}/${name}`, sha256: sha256(text), bytes: Buffer.byteLength(text), text });
    } catch (err) {
      problems.push(`${name}: ${errorMessage(err)}`);
    }
  }
  return { rules, problems };
}

/** How the mandatory rules differ from the ones a boot recorded. */
export function diffRules(before: BootRecord['rules'], now: BootRecord['rules']): RuleChange[] {
  const old = new Map(before.map((r) => [r.path, r.sha256]));
  const current = new Set(now.map((r) => r.path));
  return [
    ...now.filter((r) => old.get(r.path) !== r.sha256).map((r): RuleChange => ({ path: r.path, change: old.has(r.path) ? 'changed' : 'added' })),
    ...before.filter((r) => !current.has(r.path)).map((r): RuleChange => ({ path: r.path, change: 'removed' })),
  ];
}

/** Write the starter rules when the project has no rule manifest yet. Existing rules are never overwritten. */
async function seedRules(dir: string): Promise<boolean> {
  const rulesDir = path.join(dir, STATE_DIR, RULES_DIR);
  const manifestPath = path.join(rulesDir, MANIFEST_FILE);
  try {
    await fs.access(manifestPath);
    return false;
  } catch {
    await fs.mkdir(rulesDir, { recursive: true });
    for (const [name, text] of Object.entries(DEFAULT_RULES)) {
      await fs.writeFile(path.join(rulesDir, name), text, { encoding: 'utf-8', flag: 'wx' }).catch((err) => {
        if (errorCode(err) !== 'EEXIST') throw err;
      });
    }
    await fs.writeFile(manifestPath, JSON.stringify(DEFAULT_MANIFEST, null, 2), 'utf-8');
    return true;
  }
}

export interface Revision {
  sha: string;
  dirty: boolean | null;
}

/** Resolve the git commit of `dir`; never throws. `.colony/` is ignored for the dirty flag. */
export function resolveRevision(dir: string): Revision {
  const git = (args: string[]): string => safeGitText(dir, args);
  try {
    const sha = git(['rev-parse', 'HEAD']);
    const dirty = git(['status', '--porcelain', '--', '.', `:(exclude)${STATE_DIR}`]).length > 0;
    return { sha, dirty };
  } catch {
    return { sha: 'unknown', dirty: null };
  }
}

async function readIfExists(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf-8');
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return null;
    throw err;
  }
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** ok; missing (no file); damaged (a file that is not a valid record). The two bad cases are told apart because they mean different things. */
async function readIntegrity(stateDir: string): Promise<{ state: 'ok' | 'missing' | 'damaged'; record: IntegrityRecord | null }> {
  const text = await readIfExists(path.join(stateDir, INTEGRITY_FILE));
  if (text === null) return { state: 'missing', record: null };
  try {
    const parsed = JSON.parse(text);
    if (parsed?.v === 1 && typeof parsed.ledger === 'string' && typeof parsed.audit?.entries === 'number' && typeof parsed.audit?.head === 'string') {
      return { state: 'ok', record: parsed as IntegrityRecord };
    }
  } catch {
    /* damaged, below */
  }
  return { state: 'damaged', record: null };
}

/** The entries of an audit file up to the first line that is damaged or breaks the hash chain, and what is wrong there. */
function parseAudit(text: string): { entries: AuditEntry[]; lines: number; damage: string | null } {
  const lines = text.split('\n').filter((line) => line.trim());
  const entries: AuditEntry[] = [];
  let damage: string | null = null;
  for (const [i, line] of lines.entries()) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      damage = `${AUDIT_FILE} line ${i + 1} is not valid JSON`;
      break;
    }
    if (typeof entry !== 'object' || entry === null) {
      damage = `${AUDIT_FILE} line ${i + 1} is not an audit entry`;
      break;
    }
    entries.push(entry as AuditEntry);
  }
  const chain = AuditLog.verifyEntries(entries);
  if (chain.ok) return { entries, lines: lines.length, damage };
  return { entries: entries.slice(0, chain.brokenAt), lines: lines.length, damage: `audit log is broken: ${chain.reason}` };
}

/**
 * A Colony working session: the hub plus its persisted state under `<dir>/.colony/`.
 * The host (an LLM or a human) drives the colony through it; the session never calls a model.
 */
export class ColonySession {
  /** How many audit entries are already on disk. */
  private auditPersisted = 0;

  private constructor(
    public readonly dir: string,
    public readonly hub: ColonyHub
  ) {}

  /** Differences between the state files and what the colony wrote at its last save. Empty when they agree. */
  public integrityProblems: string[] = [];
  /** Things to tell the user that do not block (for example a missing integrity record). */
  public integrityNotes: string[] = [];

  private get stateDir(): string {
    return path.join(this.dir, STATE_DIR);
  }

  /** Load state. Throws on unreadable or malformed state files instead of silently resetting them. */
  public static async open(dir: string, options: OpenOptions = {}): Promise<ColonySession> {
    const stateDir = path.join(dir, STATE_DIR);
    const codex = new VectorCodex({ vectorStore: new FileVectorStore({ storagePath: path.join(stateDir, MEMORY_FILE) }) });
    const hub = new ColonyHub({ name: 'Colony', codex });
    await codex.reindex(); // memory written by an older embedding is re-embedded once

    const integrityProblems: string[] = [];
    const integrityNotes: string[] = [];
    const ledgerText = await readIfExists(path.join(stateDir, LEDGER_FILE));
    const recorded = Boolean((await ColonySession.readBootRecord(dir).catch(() => null))?.integrityRecord);
    // Every save writes the ledger before the integrity record, so a trace of the record means there was a ledger.
    if (ledgerText === null && (recorded || (await readIntegrity(stateDir)).state !== 'missing')) {
      if (options.acceptExternalChanges) integrityNotes.push(`${LEDGER_FILE} was missing and that was accepted: the colony starts with an empty ledger. The audit log still lists what was done before.`);
      else integrityProblems.push(`${LEDGER_FILE} is missing although the colony saved one, so its tasks are gone. The user restores the file from a backup, or runs \`colony boot --accept-changes\` in their own terminal to start with an empty ledger.`);
    }
    if (ledgerText !== null) {
      const ledger = JSON.parse(ledgerText) as LedgerFile;
      if (ledger.version !== 1 || !Array.isArray(ledger.members) || !Array.isArray(ledger.tasks) || !Array.isArray(ledger.proposals)) {
        throw new Error(`${LEDGER_FILE} has an unsupported shape`);
      }
      const integrity = await readIntegrity(stateDir);
      if (!options.acceptExternalChanges && integrity.state === 'damaged') {
        integrityProblems.push(`${INTEGRITY_FILE} is damaged (it is not a valid record), so the state cannot be checked against the last save. The user reviews the state, then runs \`colony boot --accept-changes\` in their own terminal to record it as the new baseline.`);
      } else if (integrity.state === 'missing' && recorded) {
        if (!options.acceptExternalChanges) {
          integrityProblems.push(`${INTEGRITY_FILE} is missing although the last boot recorded that it exists, so something deleted it and the state cannot be checked against the last save. The user reviews the state, then runs \`colony boot --accept-changes\` in their own terminal to record it as the new baseline.`);
        }
      } else if (integrity.state === 'missing') {
        integrityNotes.push(`${INTEGRITY_FILE} is missing, so this state could not be checked against a last save. That is normal for a state from before the record existed; it is also what deleting the record looks like, and the colony cannot tell which. The next save writes a new record.`);
      }
      if (integrity.record && !options.acceptExternalChanges && integrity.record.ledger !== sha256(ledgerText)) {
        integrityProblems.push(`${LEDGER_FILE} was changed outside the colony since its last save (its hash differs from the one recorded). The user reviews the change, then runs \`colony boot --accept-changes\` in their own terminal to take it as it is.`);
      }
      hub.registry.restore(ledger.members);
      hub.orchestrator.restore(ledger.tasks);
      hub.consensus.restore(ledger.proposals);
      if (ledger.claims !== undefined) {
        if (!Array.isArray(ledger.claims)) throw new Error(`${LEDGER_FILE} has an unsupported shape`);
        hub.claims.restore(ledger.claims);
      }
      if (ledger.router !== undefined) {
        const r = ledger.router;
        if (!r || typeof r.weights !== 'object' || typeof r.routed !== 'object' || typeof r.outcomes !== 'number' || typeof r.rewardSum !== 'number') {
          throw new Error(`${LEDGER_FILE} has an unsupported router state`);
        }
        hub.router.restore(r);
      }
    }

    const memoryText = await readIfExists(path.join(stateDir, MEMORY_FILE));
    if (memoryText !== null) {
      const parsed = JSON.parse(memoryText);
      const ok = Array.isArray(parsed) || (parsed?.v === 2 && Array.isArray(parsed.docs));
      if (!ok) throw new Error(`${MEMORY_FILE} must be a JSON array (legacy) or a v2 document file`);
      const rows: unknown[] = Array.isArray(parsed) ? parsed : parsed.docs;
      const bad = rows.findIndex((r) => typeof r !== 'object' || r === null || typeof (r as { id?: unknown }).id !== 'string');
      if (bad >= 0) throw new Error(`${MEMORY_FILE} row ${bad + 1} is not a document (a document needs an id)`);
    }

    const session = new ColonySession(dir, hub);
    session.integrityProblems = integrityProblems;
    session.integrityNotes = integrityNotes;
    const auditText = await readIfExists(path.join(stateDir, AUDIT_FILE));
    if (auditText !== null) {
      const { entries, lines, damage } = parseAudit(auditText);
      if (damage && !options.acceptExternalChanges) {
        throw new Error(`${damage}. The user reviews ${AUDIT_FILE}, then runs \`colony boot --accept-changes\` in their own terminal: it keeps the ${entries.length} valid entries before the damage and saves the damaged file next to it.`);
      }
      hub.audit.restore(entries);
      session.auditPersisted = entries.length;
      if (damage) {
        const backup = `${AUDIT_FILE}.damaged-${Date.now()}`;
        await fs.copyFile(path.join(stateDir, AUDIT_FILE), path.join(stateDir, backup), fs.constants.COPYFILE_EXCL);
        await writeFileAtomic(path.join(stateDir, AUDIT_FILE), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
        hub.audit.append({ type: 'audit.recovered', aggregateId: 'integrity', actor: 'host', payload: { damage, kept: entries.length, droppedLines: lines - entries.length, backup, damagedSha256: sha256(auditText) } }, Date.now());
        session.integrityNotes.push(`${damage}. ${entries.length} valid entries were kept, ${lines - entries.length} line(s) dropped; the damaged file is ${STATE_DIR}/${backup}.`);
      }
    }
    const integrity = await readIntegrity(stateDir);
    if (integrity.record && !options.acceptExternalChanges && !hub.audit.contains(integrity.record.audit)) {
      session.integrityProblems.push(`${AUDIT_FILE} no longer holds the entries recorded at the last save (cut short or rewritten). The user reviews it, then runs \`colony boot --accept-changes\` in their own terminal to take it as it is.`);
    }
    await hub.consensus.expireDue(); // a proposal past its deadline is closed now, not at the next vote
    return session;
  }

  public async save(): Promise<void> {
    // A state that failed its integrity check is not written over: that would accept the change silently.
    if (this.integrityProblems.length > 0) return;
    const ledger: LedgerFile = {
      version: 1,
      members: this.hub.registry.snapshot(),
      tasks: this.hub.orchestrator.snapshot(),
      proposals: this.hub.consensus.snapshot(),
      claims: this.hub.claims.snapshot(),
      router: this.hub.router.snapshot(),
    };
    await fs.mkdir(this.stateDir, { recursive: true });
    await writeFileAtomic(path.join(this.stateDir, LEDGER_FILE), JSON.stringify(ledger, null, 2));

    const fresh = this.hub.audit.snapshot().slice(this.auditPersisted);
    if (fresh.length > 0) {
      await fs.appendFile(path.join(this.stateDir, AUDIT_FILE), fresh.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf-8');
      this.auditPersisted += fresh.length;
    }

    const ledgerText = await fs.readFile(path.join(this.stateDir, LEDGER_FILE), 'utf-8');
    const integrity: IntegrityRecord = { v: 1, ledger: sha256(ledgerText), audit: this.hub.audit.anchor(), savedAt: Date.now() };
    await writeFileAtomic(path.join(this.stateDir, INTEGRITY_FILE), JSON.stringify(integrity));
  }

  /** Register the built-in profiles as members when the colony has none yet. */
  public seedBuiltinMembers(): number {
    if (this.hub.registry.getAllMembers().length > 0) return 0;
    return this.addMissingBuiltinMembers().length;
  }

  /**
   * Register the built-in profiles that are not members yet, by id. Idempotent. Boot only seeds an
   * empty colony; an existing colony gets the newer roles through `member preset standard`.
   */
  public addMissingBuiltinMembers(): string[] {
    const added: string[] = [];
    for (const [key, profile] of Object.entries(BUILTIN_AGENT_PROFILES)) {
      const id = `member_${key}`;
      if (this.hub.registry.getMember(id)) continue;
      this.hub.registry.register({
        id,
        name: profile.name,
        role: profile.role,
        capabilities: { tools: profile.capabilities, maxConcurrentTasks: profile.maxConcurrentTasks },
        metadata: { profileId: profile.id },
      });
      added.push(id);
    }
    return added;
  }

  /**
   * Boot: load and validate the state files, seed members, resolve the revision, record evidence.
   * LOADED = state valid and revision resolved; UNVERIFIABLE = state valid, revision unknown
   * (content work allowed, repository mutation not); BLOCKED = a state file is unreadable or malformed.
   */
  public static async boot(dir: string, options: OpenOptions = {}): Promise<{ record: BootRecord; session: ColonySession | null; rules: LoadedRule[] }> {
    const stateDir = path.join(dir, STATE_DIR);
    const revision = resolveRevision(dir);
    const evidence: BootRecord['evidence'] = [];
    const problems: string[] = [];

    const previous = await ColonySession.readBootRecord(dir).catch(() => null);

    for (const file of [LEDGER_FILE, MEMORY_FILE, AUDIT_FILE]) {
      try {
        const text = await readIfExists(path.join(stateDir, file));
        if (text !== null) evidence.push({ path: `${STATE_DIR}/${file}`, sha256: sha256(text), bytes: Buffer.byteLength(text) });
      } catch (err) {
        problems.push(`${file}: ${errorMessage(err)}`);
      }
    }

    let session: ColonySession | null = null;
    if (problems.length === 0) {
      try {
        session = await ColonySession.open(dir, options);
        problems.push(...session.integrityProblems);
        // 'host', not 'user': the colony cannot check that a person ran the command
        if (options.acceptExternalChanges) session.hub.audit.append({ type: 'integrity.accepted', aggregateId: 'integrity', actor: 'host' }, Date.now());
      } catch (err) {
        problems.push(errorMessage(err));
      }
    }

    if (session && previous?.audit && !session.hub.audit.contains(previous.audit)) {
      const lost = `${AUDIT_FILE}: no longer holds the entry recorded at the last boot (truncated or rewritten)`;
      if (options.acceptExternalChanges) session.integrityNotes.push(`${lost}; accepted`);
      else problems.push(lost);
    }

    // save() refuses while the state fails its integrity check
    const saves = session !== null && session.integrityProblems.length === 0;
    let loaded: LoadedRule[] = [];
    let ruleChanges: RuleChange[] = [];
    if (session) {
      await seedRules(dir);
      const result = await loadRules(dir);
      loaded = result.rules;
      problems.push(...result.problems);
      if (previous?.rules) ruleChanges = diffRules(previous.rules, loaded);
      if (ruleChanges.length > 0) {
        const list = ruleChanges.map((c) => `${c.path} (${c.change})`).join(', ');
        session.integrityNotes.push(`the binding rules differ from the last boot: ${list}. Tell the user; if they did not make this change, stop.`);
        // in the log too, because the next boot compares with the new rules and has nothing to say
        session.hub.audit.append({ type: 'rules.changed', aggregateId: 'rules', actor: 'host', payload: { changes: ruleChanges } }, Date.now());
      }
    }

    const status: BootStatus =
      session === null || problems.length > 0 ? 'BLOCKED' : revision.sha === 'unknown' ? 'UNVERIFIABLE' : 'LOADED';
    const record: BootRecord = {
      status,
      revision: revision.sha,
      dirty: revision.dirty,
      bootedAt: Date.now(),
      evidence,
      // When nothing is saved, the change is not in the log either, so the next boot must still see it.
      rules: saves || !previous?.rules ? loaded.map(({ path: p, sha256: h, bytes }) => ({ path: p, sha256: h, bytes })) : previous.rules,
      problems,
      ...(ruleChanges.length > 0 ? { ruleChanges } : {}),
      ...(saves || previous?.integrityRecord ? { integrityRecord: true } : {}),
      ...(session && session.integrityNotes.length > 0 ? { notes: session.integrityNotes } : {}),
      // A blocked boot keeps the older anchor, so the check survives it.
      audit: session && problems.length === 0 ? session.hub.audit.anchor() : previous?.audit,
    };

    if (session) {
      session.seedBuiltinMembers();
      await session.save();
    }
    // Always overwrite the boot record, so a BLOCKED boot revokes an earlier successful one.
    await fs.mkdir(stateDir, { recursive: true });
    await writeFileAtomic(path.join(stateDir, BOOT_FILE), JSON.stringify(record, null, 2));
    return { record, session, rules: loaded };
  }

  /** The record of the last successful boot, or null when the colony has not been booted. */
  public static async readBootRecord(dir: string): Promise<BootRecord | null> {
    const text = await readIfExists(path.join(dir, STATE_DIR, BOOT_FILE));
    return text === null ? null : (JSON.parse(text) as BootRecord);
  }
}
