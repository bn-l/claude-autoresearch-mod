// I20-I22: the loop's folder, /autoresearch-resume, and the band while nothing is logged.
// Claude Code's cwd follows the model's shell `cd` (NodeHost `cwd`, set mid-test), while
// the session's root stays where it started (NodeHost `root`). The case that went wrong
// for real: a loop set up in a git worktree under the main checkout, then a resume of the
// session, which starts back in the main checkout.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import * as nodePath from "node:path";
import { after, describe, test } from "node:test";

import { ALREADY_ON, nothingToResume, resumeLead } from "../plugin/hooks/app/command.ts";
import { BRANCHED } from "../plugin/hooks/app/index.ts";
import { folderNote } from "../plugin/hooks/app/system-prompt.ts";
import { Session, git, logLines, makeRepo, removeTempDir, writeFiles, type SessionOptions } from "./node-host.ts";

const dirs: string[] = [];
const sessions: Session[] = [];
after(async () => {
  for (const session of sessions) session.end();
  for (const dir of dirs) await removeTempDir(dir);
});

/** A log with a config line and `runs` runs (a baseline at 100, then lower). */
function log(runs: number): string {
  const lines = [JSON.stringify({ type: "config", name: "speed", metricName: "ms", metricUnit: "ms", bestDirection: "lower" })];
  for (let run = 1; run <= runs; run++) {
    lines.push(
      JSON.stringify({ run, commit: "abcdef0", metric: 100 - run + 1, metrics: {}, status: run === 1 ? "keep" : "discard", description: `run ${run}`, timestamp: run }),
    );
  }
  return lines.join("\n") + "\n";
}

const WORKTREE = ".claude/worktrees/wt";

/** A repo whose loop lives in a worktree under it (`runs` runs logged there), as the create skill sets one up. */
async function repoWithWorktree(runs: number): Promise<{ root: string; wt: string }> {
  const root = await makeRepo({ ".gitignore": ".claude/\n" });
  dirs.push(root);
  const wt = nodePath.join(root, WORKTREE);
  await git(root, "worktree", "add", "-q", "-b", "wt", wt, "HEAD");
  await writeFiles(wt, { ".auto/log.jsonl": log(runs), ".auto/prompt.md": "# speed\n" });
  return { root, wt };
}

function open(cwd: string, options: SessionOptions = {}): Session {
  const session = new Session(cwd, { sessionId: "s-1", timeScale: 0.05, ...options });
  sessions.push(session);
  return session;
}

const LOGGED = { commit: "abcdef0", metric: 50, status: "discard", description: "an idea", metrics: {} };

const runsIn = async (dir: string) => (await logLines(dir)).filter((line) => typeof line.run === "number").map((line) => line.run);

describe("the loop's folder (I20)", () => {
  test("a resumed session starts back in the launch folder and follows its loop into the worktree", async () => {
    const { root, wt } = await repoWithWorktree(3);

    // The person starts the loop in the main checkout; the model moves into the worktree.
    const first = await open(root).start();
    await first.command("make it faster");
    assert.equal(first.app.isModeOn(), true);
    first.host.cwd = wt;
    await first.use("log_experiment", LOGGED);
    assert.deepEqual(await runsIn(wt), [1, 2, 3, 4]);
    assert.ok(first.host.notices.some((n) => n.text === "Following the loop: 3 runs logged in .claude/worktrees/wt"));
    await first.end("prompt_input_exit");

    // Resumed: a new process, back in the main checkout, which holds no session.
    const resumed = await open(root, { store: first.host.store }).start();
    assert.equal(resumed.app.isModeOn(), true);
    assert.equal(resumed.host.view.experiment?.results.length, 4);
    assert.deepEqual(resumed.host.notices.at(-1), {
      text: "Autoresearch is on: 4 runs logged in .claude/worktrees/wt. /autoresearch-resume carries the loop on",
      level: "info",
    });

    // From the main checkout, the next run is logged in the worktree, numbered on from its log.
    await resumed.use("log_experiment", LOGGED);
    assert.deepEqual(await runsIn(wt), [1, 2, 3, 4, 5]);
    assert.equal(existsSync(nodePath.join(root, ".auto")), false);
    assert.equal(resumed.host.view.experiment?.results.length, 5);
  });

  test("a session from before folders were kept follows its active record to the log", async () => {
    const { root, wt } = await repoWithWorktree(3);
    // What the store held for the session this was found in: on for both folders, no folder record.
    const store = new Map<string, unknown>([
      [`activation:s-1:${root}`, { version: 1, workDir: root, active: true }],
      [`activation:s-1:${wt}`, { version: 1, workDir: wt, active: true }],
    ]);
    const session = await open(root, { store }).start();
    assert.equal(session.app.isModeOn(), true);
    assert.equal(session.host.view.experiment?.results.length, 3);
    assert.deepEqual(store.get("folder:s-1"), { dir: wt, workDir: wt, at: (store.get("folder:s-1") as { at: number }).at });
  });

  test("a cd into a plain subfolder doesn't move the loop", async () => {
    const root = await makeRepo({ "src/deep/a.js": "1\n" });
    dirs.push(root);
    await writeFiles(root, { ".auto/log.jsonl": log(2) });
    const session = await open(root).start();
    session.host.cwd = nodePath.join(root, "src", "deep");
    await session.use("log_experiment", LOGGED);
    assert.deepEqual(await runsIn(root), [1, 2, 3]);
    assert.equal(existsSync(nodePath.join(root, "src", "deep", ".auto")), false);
  });

  test("a loop with logged runs stays put while the shell visits another session's folder", async () => {
    const { root, wt } = await repoWithWorktree(3);
    await writeFiles(root, { ".auto/log.jsonl": log(2) });
    const session = await open(root).start();
    assert.equal(session.app.isModeOn(), true);
    session.host.cwd = wt;
    await session.use("log_experiment", LOGGED);
    assert.deepEqual(await runsIn(root), [1, 2, 3]);
    assert.deepEqual(await runsIn(wt), [1, 2, 3]);
  });

  test("a new worktree doesn't land in the main checkout's session", async () => {
    const root = await makeRepo({ ".gitignore": ".claude/\n" });
    dirs.push(root);
    await writeFiles(root, { ".auto/log.jsonl": log(2) });
    // The worktree has no session yet: the lookup stops at its own .git.
    const other = nodePath.join(root, ".claude/worktrees/other");
    await git(root, "worktree", "add", "-q", "-b", "other", other, "HEAD");
    const session = await open(other).start();
    assert.equal(session.app.isModeOn(), false);
    assert.equal(session.host.view.experiment?.results.length, 0);
  });

  test("the system prompt says where the loop's folder is when it isn't the session's", async () => {
    const { root, wt } = await repoWithWorktree(3);
    const store = new Map<string, unknown>([["folder:s-1", { dir: wt, workDir: wt }], [`activation:s-1:${wt}`, { version: 1, workDir: wt, active: true }]]);
    const session = await open(root, { store }).start();
    await session.prompt();
    assert.match((await session.app.promptSection())!, new RegExp(folderNote(wt).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    const here = await open(wt, { sessionId: "s-2" }).start();
    await here.prompt();
    assert.doesNotMatch((await here.app.promptSection())!, /not the folder this session started in/);
  });

  test("a hot reload keeps the folder", async () => {
    const { root, wt } = await repoWithWorktree(3);
    const first = await open(root).start();
    await first.command("make it faster");
    first.host.cwd = wt;
    await first.use("log_experiment", LOGGED);
    first.crash();

    // Reloaded: the engine's loop state is kept, the module's variables are new; the shell is back at the root.
    const reloaded = await open(root, { store: first.host.store, loop: first.host.loop }).start();
    assert.equal(reloaded.app.isModeOn(), true);
    assert.equal(reloaded.host.view.experiment?.results.length, 4);
  });
});

describe("/branch (I23)", () => {
  test("the branch starts with the mode off and leaves the loop's session as it was", async () => {
    const root = await makeRepo();
    dirs.push(root);
    await writeFiles(root, { ".auto/log.jsonl": log(2) });
    const session = await open(root).start();
    await session.turn(() => session.use("log_experiment", LOGGED));
    assert.equal(session.app.isModeOn(), true);
    const savedLoop = session.host.store.get("resume:s-1");
    assert.ok(savedLoop, "the loop is saved for a restart");

    // Claude Code's /branch: the window goes on under a new session id.
    session.host.sessionIdValue = "s-branch";
    await session.app.sessionBranched();

    assert.equal(session.app.isModeOn(), false);
    assert.equal(session.host.notices.at(-1)?.text, BRANCHED);
    assert.equal(session.ctx.runtime.pendingResumeMessage, null);
    assert.equal(await session.app.promptSection(), null);
    // Its /compact is Claude Code's own again.
    assert.equal(await session.app.compact({ trigger: "manual", messages: [] }), null);
    // The loop's session keeps its mode and its saved loop; the branch remembers the folder.
    assert.equal(session.host.store.get("activation:s-1:" + root), undefined);
    assert.deepEqual(session.host.store.get("resume:s-1"), savedLoop);
    assert.deepEqual((session.host.store.get(`activation:s-branch:${root}`) as { active: boolean }).active, false);
    assert.equal((session.host.store.get("folder:s-branch") as { workDir: string }).workDir, root);

    // Wanted here after all: /autoresearch-resume carries it on in the branch.
    await session.app.resumeCommand();
    assert.equal(session.app.isModeOn(), true);
    await session.host.waitFor(() => session.host.submitted.some((text) => text.startsWith("Carry on the autoresearch loop.")), 2000, "the resume");
  });

  test("a branch while the mode is off changes nothing but the session id", async () => {
    const root = await makeRepo();
    dirs.push(root);
    const session = await open(root).start();
    session.host.sessionIdValue = "s-branch";
    await session.app.sessionBranched();
    assert.equal(session.app.isModeOn(), false);
    assert.deepEqual(session.host.notices, []);
    assert.equal(session.ctx.sessionId, "s-branch");
  });
});

describe("/autoresearch-resume (I21)", () => {
  test("carries the loop on in its folder, telling the model where that is", async () => {
    const { root, wt } = await repoWithWorktree(3);
    const store = new Map<string, unknown>([["folder:s-1", { dir: wt, workDir: wt }], [`activation:s-1:${wt}`, { version: 1, workDir: wt, active: true }]]);
    const session = await open(root, { store }).start();
    await session.app.resumeCommand();

    await session.host.waitFor(() => session.host.submitted.length === 1, 2000, "the resume");
    const sent = session.host.submitted[0]!;
    assert.ok(sent.startsWith(resumeLead(wt, true)), sent);
    assert.match(sent, /Run the next iteration now\./);
    assert.equal(session.host.notices.at(-1)?.text, "Resuming the loop: 3 runs logged in .claude/worktrees/wt");
  });

  test("turns the mode back on after an off", async () => {
    const root = await makeRepo();
    dirs.push(root);
    await writeFiles(root, { ".auto/log.jsonl": log(2) });
    const session = await open(root).start();
    await session.command("off");
    assert.equal(session.app.isModeOn(), false);

    await session.command("resume");
    assert.equal(session.app.isModeOn(), true);
    await session.host.waitFor(() => session.host.submitted.length === 1, 2000, "the resume");
    assert.ok(session.host.submitted[0]!.startsWith(resumeLead(root, false)));
    // The decision is recorded: the session comes back on in its next process.
    const again = await open(root, { store: session.host.store }).start();
    assert.equal(again.app.isModeOn(), true);
  });

  test("says there is nothing to resume where no session is", async () => {
    const root = await makeRepo();
    dirs.push(root);
    const session = await open(root).start();
    await session.app.resumeCommand();
    assert.equal(session.app.isModeOn(), false);
    assert.deepEqual(session.host.submitted, []);
    assert.equal(session.host.notices.at(-1)?.text, nothingToResume(null));
  });

  test("/autoresearch <goal> while the mode is on points to it", async () => {
    const root = await makeRepo();
    dirs.push(root);
    await writeFiles(root, { ".auto/log.jsonl": log(2) });
    const session = await open(root).start();
    await session.command("another goal");
    assert.equal(session.host.notices.at(-1)?.text, ALREADY_ON);
    assert.deepEqual(session.host.submitted, []);
  });

  test("a resume pending when it is run is replaced, not doubled", async () => {
    const root = await makeRepo();
    dirs.push(root);
    await writeFiles(root, { ".auto/log.jsonl": log(2) });
    // A long resume window, so the pending one would still be waiting.
    const session = await open(root, { timeScale: 1 }).start();
    await session.turn(() => session.use("log_experiment", LOGGED));
    assert.notEqual(session.ctx.runtime.pendingResumeMessage, null);

    await session.app.resumeCommand();
    assert.equal(session.ctx.runtime.pendingResumeMessage, null);
    await session.host.waitFor(() => session.host.submitted.length === 1, 2000, "the resume");
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.equal(session.host.submitted.length, 1);
  });
});
