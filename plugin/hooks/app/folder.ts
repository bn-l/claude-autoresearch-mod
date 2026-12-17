// Not in upstream (I20): where the loop's files are. Upstream reads and writes them under
// pi's ctx.cwd, which never changes in a session. Claude Code's cwd follows the model's
// shell `cd`, into a subfolder or into a git worktree the loop works in, and a new
// process for the session (a resume, a restart) starts back where Claude Code was
// launched. Taking the folder from the cwd each time split the loop: its state read from
// one folder, its runs logged in another. So the folder is looked up here and then kept;
// activation.ts decides when it may move (loopFolder) and what loading it means.
//
// The lookup only finds; it never moves the session. Moving the session's own folder
// (`/cd`, or launching Claude Code in the worktree) would change where the person's
// project hooks and settings resolve.

import { posix as path } from "../upstream/vendor/path.js";
import { AUTO_DIR, sessionFileCandidates } from "../upstream/paths-core.ts";
import { canonicalPath, resolveWorkDir, sessionFilesOf, type Ctx } from "./context.ts";
import type { Host, LoopFolder } from "./host.ts";

const FOLDER_KEY_PREFIX = "folder:";
const FOLDER_KEYS_KEPT = 400;

/** Whether `dir` holds an autoresearch session: a `.auto/` folder, or upstream's legacy files. */
export async function hasSessionAt(host: Host, dir: string): Promise<boolean> {
  if ((await host.kind(path.join(dir, AUTO_DIR))) === "directory") return true;
  for (const kind of ["log", "prompt", "config"] as const) {
    if (await host.exists(sessionFileCandidates(dir, kind).legacy)) return true;
  }
  return false;
}

/**
 * The nearest folder at or above `start` that holds a session, not past the git checkout
 * `start` is in (a worktree's own `.git` stops it, so a new worktree never lands in the
 * main checkout's session); null when there is none.
 */
export async function sessionFolderAbove(host: Host, start: string): Promise<string | null> {
  let dir = path.resolve(start);
  for (;;) {
    if (await hasSessionAt(host, dir)) return dir;
    if (await host.exists(path.join(dir, ".git"))) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The folder for `dir`, with its config's workingDir applied; both paths canonical. */
export async function folderAt(host: Host, dir: string): Promise<LoopFolder> {
  const canonicalDir = await canonicalPath(host, dir);
  return { dir: canonicalDir, workDir: await canonicalPath(host, await resolveWorkDir(host, canonicalDir)) };
}

export async function hasLogIn(host: Host, workDir: string): Promise<boolean> {
  const files = await sessionFilesOf(host, workDir);
  return files.exists(files.path("log"));
}

const folderKey = (sessionId: string): string => `${FOLDER_KEY_PREFIX}${sessionId}`;

/** The folder this session's loop last used, as kept in the store; null when none is. */
export async function rememberedFolder(ctx: Ctx): Promise<LoopFolder | null> {
  const value = (await ctx.host.storeGet(folderKey(ctx.sessionId)).catch(() => undefined)) as
    | { dir?: unknown; workDir?: unknown }
    | undefined;
  if (typeof value?.dir !== "string" || typeof value.workDir !== "string") return null;
  return { dir: value.dir, workDir: value.workDir };
}

/** Keeps this session's folder in the store, for the next process (a resume, a restart). */
export async function rememberFolder(ctx: Ctx): Promise<void> {
  const folder = ctx.folder;
  if (!folder || !ctx.sessionId) return;
  const json = JSON.stringify(folder);
  if (ctx.folderSaved === json) return;
  try {
    await ctx.host.storeSet(folderKey(ctx.sessionId), { ...folder, at: Date.now() });
    ctx.folderSaved = json;
    const keys = (await ctx.host.storeKeys()).filter((key) => key.startsWith(FOLDER_KEY_PREFIX));
    for (const key of keys.slice(0, Math.max(0, keys.length - FOLDER_KEYS_KEPT))) await ctx.host.storeDelete(key);
  } catch {
    // A full store loses it; the next process looks the folder up from its cwd.
  }
}

/**
 * The folder as the person reads it: relative to where the session started when inside
 * it, else absolute; null when it is that folder.
 */
export function folderLabel(workDir: string, root: string): string | null {
  const relative = path.relative(root, workDir);
  if (relative === "") return null;
  return relative.startsWith("..") || path.isAbsolute(relative) ? workDir : relative;
}
