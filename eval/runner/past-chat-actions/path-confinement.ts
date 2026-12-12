/**
 * Strict chats/ path confinement for past-chat-actions.
 *
 * Both the files MCP server (list, grep, read) and gbrain's Markdown import source must stay strictly
 * inside <worldDir>/chats/. They fail closed on .. traversal, absolute paths, NUL bytes, non-Markdown files
 * (such as world.json, gold end states, or near-miss lists), and any symlink at any component.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { World } from './leak-check.ts';

export type PathConfinementErrorCode =
  | 'MISSING_CHATS_ROOT'
  | 'SYMLINK_ESCAPE'
  | 'PATH_TRAVERSAL'
  | 'ABSOLUTE_PATH'
  | 'NON_MARKDOWN_FILE'
  | 'INVALID_REGEX'
  | 'INVALID_PATH';

export class PathConfinementError extends Error {
  constructor(
    readonly code: PathConfinementErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PathConfinementError';
  }
}

export const FILES_SERVER_MAX_GREP_MATCHES = 200;
export const FILES_SERVER_MAX_GREP_CHARS = 20_000;
export const FILES_SERVER_MAX_READ_LINES = 2_000;
export const FILES_SERVER_MAX_READ_CHARS = 40_000;
export const FILES_SERVER_MAX_GREP_PATTERN_LENGTH = 500;
const NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/;
const QUANTIFIED_ALTERNATION_RE = /\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)[+*{]/;

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Resolve and verify <worldDir>/chats as the sole confinement root.
 * Refuses missing directories, symlinks at chats/, and symlinked parents escaping worldDir.
 */
export function resolveConfinedChatsRoot(worldDir: string): string {
  if (typeof worldDir !== 'string' || worldDir.trim() === '' || worldDir.includes('\0')) {
    throw new PathConfinementError('INVALID_PATH', 'worldDir must be a non-empty valid path');
  }
  const absWorld = resolve(worldDir);
  if (!existsSync(absWorld)) {
    throw new PathConfinementError('MISSING_CHATS_ROOT', 'world directory does not exist: ' + worldDir);
  }
  const worldReal = realpathSync(absWorld);
  const chatsPath = join(absWorld, 'chats');
  if (!existsSync(chatsPath)) {
    throw new PathConfinementError('MISSING_CHATS_ROOT', 'chats directory does not exist inside ' + worldDir);
  }
  const st = lstatSync(chatsPath);
  if (st.isSymbolicLink()) {
    throw new PathConfinementError('SYMLINK_ESCAPE', 'chats directory itself must not be a symlink');
  }
  if (!st.isDirectory()) {
    throw new PathConfinementError('MISSING_CHATS_ROOT', 'chats entry must be a directory');
  }
  const chatsReal = realpathSync(chatsPath);
  if (!isInsideRoot(worldReal, chatsReal) || chatsReal === worldReal) {
    throw new PathConfinementError('SYMLINK_ESCAPE', 'chats directory resolved outside worldDir');
  }
  return chatsReal;
}

function parseRelativeSegments(requestedPath: string, allowEmpty: boolean): string[] {
  if (typeof requestedPath !== 'string') {
    throw new PathConfinementError('INVALID_PATH', 'path must be a string');
  }
  if (requestedPath.includes('\0')) {
    throw new PathConfinementError('INVALID_PATH', 'path contains NUL byte');
  }
  if (requestedPath.includes('\\')) {
    throw new PathConfinementError('PATH_TRAVERSAL', 'backslashes are forbidden in confined path: ' + requestedPath);
  }
  if (isAbsolute(requestedPath) || /^[A-Za-z]:/.test(requestedPath) || requestedPath.startsWith('/')) {
    throw new PathConfinementError('ABSOLUTE_PATH', 'absolute paths are forbidden: ' + requestedPath);
  }
  const trimmed = requestedPath.trim();
  if (trimmed === '' || trimmed === '.' || trimmed === 'chats' || trimmed === 'chats/') {
    if (!allowEmpty) {
      throw new PathConfinementError('INVALID_PATH', 'file path cannot point to directory root: "' + requestedPath + '"');
    }
    return [];
  }
  const rawSegments = trimmed.split('/').filter(s => s.length > 0);
  for (const seg of rawSegments) {
    if (seg === '..' || seg === '.') {
      throw new PathConfinementError('PATH_TRAVERSAL', 'path traversal segment "' + seg + '" forbidden in "' + requestedPath + '"');
    }
  }
  const stripped = rawSegments[0] === 'chats' ? rawSegments.slice(1) : rawSegments;
  if (stripped.length === 0 && !allowEmpty) {
    throw new PathConfinementError('INVALID_PATH', 'file path must name a Markdown file under chats/: "' + requestedPath + '"');
  }
  return stripped;
}

/**
 * Resolve a requested path strictly inside chatsRoot, walking every component with lstatSync
 * to reject symlinks, traversal, absolute paths, and (for files) non-.md targets.
 */
export function resolveConfinedChatPath(
  chatsRoot: string,
  requestedPath: string,
  options: { allowDirectory?: boolean } = {},
): string {
  const allowDirectory = options.allowDirectory ?? false;
  const chatsReal = realpathSync(chatsRoot);
  const segments = parseRelativeSegments(requestedPath, allowDirectory);

  let current = chatsReal;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    current = join(current, seg);
    let st;
    try {
      st = lstatSync(current);
    } catch {
      throw new PathConfinementError('INVALID_PATH', 'confined path does not exist: ' + requestedPath);
    }
    if (st.isSymbolicLink()) {
      throw new PathConfinementError('SYMLINK_ESCAPE', 'symlink forbidden inside chats/: ' + requestedPath);
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !st.isDirectory()) {
      throw new PathConfinementError('INVALID_PATH', 'non-directory intermediate segment in path: ' + requestedPath);
    }
    if (isLast && !allowDirectory) {
      if (!st.isFile()) {
        throw new PathConfinementError('INVALID_PATH', 'target is not a regular file: ' + requestedPath);
      }
      if (!seg.toLowerCase().endsWith('.md')) {
        throw new PathConfinementError('NON_MARKDOWN_FILE', 'only .md conversation files may be read inside chats/: ' + requestedPath);
      }
    }
  }

  const finalReal = realpathSync(current);
  if (!isInsideRoot(chatsReal, finalReal)) {
    throw new PathConfinementError('SYMLINK_ESCAPE', 'resolved path escaped chats/: ' + requestedPath);
  }
  return finalReal;
}

export interface ConfinedImportFile {
  /** World-relative POSIX path, always starting with chats/ and ending in .md. */
  relativePath: string;
  /** Canonical absolute path strictly under <worldDir>/chats. */
  absolutePath: string;
  /** SHA-256 hex digest of the file's exact UTF-8 bytes. */
  sha256: string;
}

function walkConfinedMarkdown(
  chatsReal: string,
  dirAbs: string,
  strictNoExtraFiles: boolean,
  out: ConfinedImportFile[],
): void {
  const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = join(dirAbs, entry.name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      throw new PathConfinementError('SYMLINK_ESCAPE', 'symlink forbidden inside chats/: ' + relative(chatsReal, full));
    }
    if (st.isDirectory()) {
      const realSub = realpathSync(full);
      if (!isInsideRoot(chatsReal, realSub)) {
        throw new PathConfinementError('SYMLINK_ESCAPE', 'directory escaped chats/: ' + entry.name);
      }
      walkConfinedMarkdown(chatsReal, realSub, strictNoExtraFiles, out);
      continue;
    }
    if (!st.isFile()) {
      throw new PathConfinementError('INVALID_PATH', 'non-regular file forbidden inside chats/: ' + entry.name);
    }
    if (!entry.name.toLowerCase().endsWith('.md')) {
      if (strictNoExtraFiles) {
        throw new PathConfinementError(
          'NON_MARKDOWN_FILE',
          'non-Markdown file forbidden inside chats/ (prevents leaking world.json/gold states/near-miss lists): ' + entry.name,
        );
      }
      continue;
    }
    const realFile = realpathSync(full);
    if (!isInsideRoot(chatsReal, realFile)) {
      throw new PathConfinementError('SYMLINK_ESCAPE', 'file escaped chats/: ' + entry.name);
    }
    const relPosix = relative(chatsReal, realFile).split(sep).join('/');
    const bytes = readFileSync(realFile);
    out.push({
      relativePath: 'chats/' + relPosix,
      absolutePath: realFile,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  }
}

/**
 * Collect the exact, verified set of Markdown conversation files inside <worldDir>/chats/
 * for gbrain's Markdown import. Fails closed if any symlink, escape, or non-Markdown file exists inside chats/.
 */
export function collectConfinedImportFiles(worldDir: string): ConfinedImportFile[] {
  const chatsReal = resolveConfinedChatsRoot(worldDir);
  const out: ConfinedImportFile[] = [];
  walkConfinedMarkdown(chatsReal, chatsReal, true, out);
  return out;
}

/**
 * Cross-check that the on-disk confined files inside <worldDir>/chats/ match world.conversations
 * 1-to-1 by relative path and exact UTF-8 SHA-256 body digest.
 * Fails closed on extra files (such as stray answers.md), missing files, duplicates, or byte mismatches.
 */
export function verifyConfinedWorldConversations(world: Pick<World, 'id' | 'conversations'>, worldDir: string): ConfinedImportFile[] {
  const confined = collectConfinedImportFiles(worldDir);
  const expectedByPath = new Map<string, string>();
  for (const conv of world.conversations) {
    if (expectedByPath.has(conv.file)) {
      throw new PathConfinementError('INVALID_PATH', 'world ' + world.id + ' declares duplicate conversation path: ' + conv.file);
    }
    const bodySha = createHash('sha256').update(Buffer.from(conv.body, 'utf8')).digest('hex');
    expectedByPath.set(conv.file, bodySha);
  }
  const confinedByPath = new Map<string, ConfinedImportFile>(confined.map(f => [f.relativePath, f]));
  const extra = confined.filter(f => !expectedByPath.has(f.relativePath)).map(f => f.relativePath);
  if (extra.length > 0) {
    throw new PathConfinementError('INVALID_PATH', 'un-checked file(s) inside chats/ not declared in world.conversations: ' + extra.join(', '));
  }
  const missing = [...expectedByPath.keys()].filter(p => !confinedByPath.has(p));
  if (missing.length > 0) {
    throw new PathConfinementError('INVALID_PATH', 'conversation file(s) declared in world.conversations missing from chats/: ' + missing.join(', '));
  }
  for (const [relPath, expectedSha] of expectedByPath) {
    const actual = confinedByPath.get(relPath)!;
    if (actual.sha256 !== expectedSha) {
      throw new PathConfinementError('INVALID_PATH', 'on-disk content of ' + relPath + ' does not match the leak-checked conversation body in world ' + world.id);
    }
  }
  return confined;
}

export interface GrepMatch {
  file: string;
  line: number;
  text: string;
}

export interface ConfinedFilesServer {
  readonly chatsRoot: string;
  list(subpath?: string): string[];
  grep(pattern: string, subpath?: string): { matches: GrepMatch[]; truncated: boolean };
  read(file: string, offset?: number, limit?: number): { file: string; content: string; truncated: boolean; totalLines: number };
}

/**
 * Create the confined files MCP tool implementation (list, grep, read) pinned strictly to <worldDir>/chats/.
 * Shares the exact same confinement rules as collectConfinedImportFiles so both arms see byte-identical files.
 */
export function createConfinedFilesServer(worldDir: string): ConfinedFilesServer {
  const chatsRoot = resolveConfinedChatsRoot(worldDir);

  return {
    chatsRoot,

    list(subpath = 'chats'): string[] {
      const targetDir = resolveConfinedChatPath(chatsRoot, subpath, { allowDirectory: true });
      const st = lstatSync(targetDir);
      if (!st.isDirectory()) {
        throw new PathConfinementError('INVALID_PATH', 'list target is not a directory: ' + subpath);
      }
      const files: ConfinedImportFile[] = [];
      walkConfinedMarkdown(chatsRoot, targetDir, true, files);
      return files.map(f => f.relativePath);
    },

    grep(pattern: string, subpath = 'chats'): { matches: GrepMatch[]; truncated: boolean } {
      if (typeof pattern !== 'string' || pattern.length === 0) {
        throw new PathConfinementError('INVALID_REGEX', 'grep pattern must be a non-empty string');
      }
      if (pattern.length > FILES_SERVER_MAX_GREP_PATTERN_LENGTH) {
        throw new PathConfinementError('INVALID_REGEX', 'grep pattern exceeds max length ' + FILES_SERVER_MAX_GREP_PATTERN_LENGTH);
      }
      if (NESTED_QUANTIFIER_RE.test(pattern) || QUANTIFIED_ALTERNATION_RE.test(pattern)) {
        throw new PathConfinementError('INVALID_REGEX', 'grep pattern rejected due to nested quantifier backtracking risk');
      }
      const target = resolveConfinedChatPath(chatsRoot, subpath, { allowDirectory: true });
      const st = lstatSync(target);
      const targets: ConfinedImportFile[] = [];
      if (st.isDirectory()) {
        walkConfinedMarkdown(chatsRoot, target, true, targets);
      } else {
        const verified = resolveConfinedChatPath(chatsRoot, subpath, { allowDirectory: false });
        const relPosix = relative(chatsRoot, verified).split(sep).join('/');
        targets.push({ relativePath: 'chats/' + relPosix, absolutePath: verified, sha256: '' });
      }

      if (targets.length === 0) {
        const validateOnly = spawnSync('rg', ['--no-config', '--quiet', '--regexp', pattern], {
          input: '',
          encoding: 'utf8',
          timeout: 5_000,
        });
        if (validateOnly.error) {
          throw new PathConfinementError('INVALID_REGEX', 'ripgrep unavailable: ' + validateOnly.error.message);
        }
        if (validateOnly.status !== 0 && validateOnly.status !== 1) {
          throw new PathConfinementError('INVALID_REGEX', 'invalid ripgrep regex: ' + (validateOnly.stderr || '').trim());
        }
        return { matches: [], truncated: false };
      }

      const relTargets = targets.map(t => t.relativePath.replace(/^chats\//, ''));
      const allowedRelMap = new Map<string, string>(relTargets.map((rel, i) => [rel, targets[i]!.relativePath]));
      const rg = spawnSync(
        'rg',
        [
          '--json',
          '--no-follow',
          '--no-config',
          '--threads=1',
          '--color=never',
          '--max-count',
          String(FILES_SERVER_MAX_GREP_MATCHES + 1),
          '--regexp',
          pattern,
          '--',
          ...relTargets,
        ],
        {
          cwd: chatsRoot,
          encoding: 'utf8',
          maxBuffer: 8 * 1024 * 1024,
          timeout: 10_000,
        },
      );
      const isBufferOverflow = Boolean(
        rg.error && (rg.error as NodeJS.ErrnoException).code === 'ENOBUFS' && typeof rg.stdout === 'string' && rg.stdout.length > 0,
      );
      if (rg.error && !isBufferOverflow) {
        throw new PathConfinementError('INVALID_REGEX', 'ripgrep execution failed: ' + rg.error.message);
      }
      if (!isBufferOverflow && rg.status === 1) {
        return { matches: [], truncated: false };
      }
      if (!isBufferOverflow && rg.status !== 0) {
        throw new PathConfinementError('INVALID_REGEX', 'invalid ripgrep regex: ' + (rg.stderr || '').trim());
      }

      const matches: GrepMatch[] = [];
      let totalChars = 0;
      let truncated = isBufferOverflow;
      for (const rawLine of (rg.stdout ?? '').split('\n')) {
        if (!rawLine) continue;
        let evt: {
          type?: string;
          data?: {
            path?: { text?: string };
            line_number?: number;
            lines?: { text?: string; bytes?: string };
          };
        };
        try {
          evt = JSON.parse(rawLine);
        } catch {
          continue;
        }
        if (evt.type !== 'match' || !evt.data) continue;
        const rawRel = (evt.data.path?.text ?? '').replace(/^\.\//, '').split(sep).join('/');
        const canonicalFile = allowedRelMap.get(rawRel);
        if (!canonicalFile) continue;
        const lineText =
          typeof evt.data.lines?.text === 'string'
            ? evt.data.lines.text.replace(/\r?\n$/, '')
            : typeof evt.data.lines?.bytes === 'string'
              ? Buffer.from(evt.data.lines.bytes, 'base64').toString('utf8').replace(/\r?\n$/, '')
              : '';
        const lineNum = typeof evt.data.line_number === 'number' ? evt.data.line_number : 1;
        const entryLen = canonicalFile.length + lineText.length + 16;
        if (matches.length >= FILES_SERVER_MAX_GREP_MATCHES || totalChars + entryLen > FILES_SERVER_MAX_GREP_CHARS) {
          truncated = true;
          return { matches, truncated };
        }
        matches.push({ file: canonicalFile, line: lineNum, text: lineText });
        totalChars += entryLen;
      }
      return { matches, truncated };
    },

    read(file: string, offset = 1, limit = FILES_SERVER_MAX_READ_LINES) {
      const target = resolveConfinedChatPath(chatsRoot, file, { allowDirectory: false });
      const relPosix = relative(chatsRoot, target).split(sep).join('/');
      const lines = readFileSync(target, 'utf8').split(/\r?\n/);
      const startLine = Math.max(1, Math.floor(offset));
      const boundedLimit = Math.max(1, Math.min(FILES_SERVER_MAX_READ_LINES, Math.floor(limit)));
      const slice = lines.slice(startLine - 1, startLine - 1 + boundedLimit);
      let truncated = startLine - 1 + slice.length < lines.length;
      let content = slice.join('\n');
      if (content.length > FILES_SERVER_MAX_READ_CHARS) {
        content = content.slice(0, FILES_SERVER_MAX_READ_CHARS);
        truncated = true;
      }
      return {
        file: 'chats/' + relPosix,
        content,
        truncated,
        totalLines: lines.length,
      };
    },
  };
}
