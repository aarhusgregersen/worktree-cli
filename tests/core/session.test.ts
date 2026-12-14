import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type SessionStore,
  type SessionSystem,
  buildHeadlessArgs,
  buildInteractiveResumeArgs,
  claudeEnv,
  createSessionStore,
  resolveHeadless,
  worktreeSessionKey,
} from "../../src/core/session.js";

const SESSION_ID = "11111111-2222-3333-4444-555555555555";

let root: string;
let commonDir: string;
let worktreePath: string;
let processes: Map<number, string>;
let nextPid: number;

const system = (): SessionSystem => ({
  spawnDetached: vi.fn((request) => {
    const pid = nextPid++;
    processes.set(pid, `claude ${request.args.join(" ")}`);
    return pid;
  }),
  spawnInteractive: vi.fn(async (_request, onStart) => {
    onStart(9999);
    return 0;
  }),
  processCommand: vi.fn((pid: number) => processes.get(pid)),
  kill: vi.fn((pid: number) => {
    processes.delete(pid);
  }),
  sleep: vi.fn(async () => undefined),
  now: () => new Date("2026-12-12T10:00:00.000Z"),
  uuid: () => "11111111-2222-3333-4444-555555555555",
});

const finishRun = (store: SessionStore, result: object): void => {
  appendFileSync(
    join(store.dir(worktreePath), "runs.jsonl"),
    `${JSON.stringify(result)}\n`,
  );
  processes.clear();
};

const start = (store: SessionStore, prompt = "do the thing") =>
  store.start({
    worktreePath,
    prompt,
    model: "sonnet",
    autoMode: true,
    env: { PATH: "/bin" },
  });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "wtr-session-")));
  commonDir = join(root, "repo", ".git");
  worktreePath = join(root, "feature");
  mkdirSync(join(commonDir, "worktrees", "feature-admin"), { recursive: true });
  mkdirSync(worktreePath);
  writeFileSync(
    join(worktreePath, ".git"),
    `gitdir: ${join(commonDir, "worktrees", "feature-admin")}\n`,
  );
  processes = new Map();
  nextPid = 1000;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("claude invocation", () => {
  it("builds headless args for a new and a resumed session", () => {
    expect(
      buildHeadlessArgs({
        sessionId: "sid",
        resume: false,
        autoMode: true,
        model: "opus",
      }),
    ).toEqual([
      "-p",
      "--session-id",
      "sid",
      "--output-format",
      "json",
      "--permission-mode",
      "auto",
      "--model",
      "opus",
    ]);
    expect(
      buildHeadlessArgs({
        sessionId: "sid",
        resume: true,
        autoMode: false,
        model: null,
      }),
    ).toEqual(["-p", "--resume", "sid", "--output-format", "json"]);
  });

  it("builds interactive resume args", () => {
    expect(
      buildInteractiveResumeArgs({
        sessionId: "sid",
        autoMode: true,
        model: null,
      }),
    ).toEqual(["--resume", "sid", "--permission-mode", "auto"]);
  });

  it("drops CLAUDECODE so a nested session is allowed to start", () => {
    expect(
      claudeEnv({ CLAUDECODE: "1", HOME: "/h" }, { WT_PATH: "/w" }),
    ).toEqual({ HOME: "/h", WT_PATH: "/w" });
  });
});

describe("worktreeSessionKey", () => {
  it("uses git's admin dir name for a linked worktree", () => {
    expect(worktreeSessionKey(worktreePath)).toBe("feature-admin");
  });

  it("falls back to the directory name", () => {
    expect(worktreeSessionKey(join(root, "missing"))).toBe("missing");
  });
});

describe("session store", () => {
  it("starts a detached session with state outside the worktree", () => {
    const sys = system();
    const store = createSessionStore(commonDir, sys);
    const started = start(store);

    expect(started).toEqual({
      ok: true,
      value: {
        sessionId: "11111111-2222-3333-4444-555555555555",
        cwd: worktreePath,
        pid: 1000,
        model: "sonnet",
        runs: 1,
        resultsBeforeRun: 0,
        startedAt: "2026-12-12T10:00:00.000Z",
        lastRunAt: "2026-12-12T10:00:00.000Z",
      },
    });
    const dir = join(commonDir, "wtr", "sessions", "feature-admin");
    expect(store.dir(worktreePath)).toBe(dir);
    expect(readFileSync(join(dir, "prompt-1.md"), "utf-8")).toBe(
      "do the thing",
    );
    expect(sys.spawnDetached).toHaveBeenCalledWith({
      command: "claude",
      args: buildHeadlessArgs({
        sessionId: "11111111-2222-3333-4444-555555555555",
        resume: false,
        autoMode: true,
        model: "sonnet",
      }),
      cwd: worktreePath,
      env: { PATH: "/bin" },
      stdinPath: join(dir, "prompt-1.md"),
      stdoutPath: join(dir, "runs.jsonl"),
      stderrPath: join(dir, "session.log"),
    });
    expect(readdirSync(worktreePath)).toEqual([".git"]);
  });

  it("reports a running session, then its last result once it stops", () => {
    const store = createSessionStore(commonDir, system());
    start(store);
    expect(store.summary(worktreePath)).toMatchObject({
      state: "running",
      runs: 1,
      lastResult: null,
    });

    finishRun(store, { type: "result", is_error: false, result: "OK" });
    expect(store.summary(worktreePath)).toEqual({
      state: "stopped",
      sessionId: "11111111-2222-3333-4444-555555555555",
      runs: 1,
      lastRunAt: "2026-12-12T10:00:00.000Z",
      lastResult: { isError: false, summary: "OK" },
    });
  });

  it("truncates the summary and flags error results", () => {
    const store = createSessionStore(commonDir, system());
    start(store);
    finishRun(store, { is_error: true, result: `x\n${"y".repeat(300)}` });
    const summary = store.summary(worktreePath)?.lastResult;
    expect(summary?.isError).toBe(true);
    expect(summary?.summary).toHaveLength(120);
    expect(summary?.summary.startsWith("x y")).toBe(true);
  });

  it("flags a stopped run that left no result", () => {
    const store = createSessionStore(commonDir, system());
    start(store);
    processes.clear();
    expect(store.summary(worktreePath)?.lastResult).toMatchObject({
      isError: true,
    });
  });

  it("does not trust a reused pid that is no longer claude", () => {
    const store = createSessionStore(commonDir, system());
    start(store);
    processes.set(1000, "/usr/sbin/sshd");
    expect(store.summary(worktreePath)?.state).toBe("stopped");
  });

  it("does not trust a reused pid that is another claude session", () => {
    const store = createSessionStore(commonDir, system());
    start(store);
    processes.set(1000, "claude --resume 99999999-0000-0000-0000-000000000000");
    expect(store.summary(worktreePath)?.state).toBe("stopped");
  });

  it("ignores a record left by a different worktree path", () => {
    const store = createSessionStore(commonDir, system());
    start(store);
    const record = join(store.dir(worktreePath), "session.json");
    const stale = JSON.parse(readFileSync(record, "utf-8"));
    writeFileSync(record, JSON.stringify({ ...stale, cwd: "/elsewhere" }));
    expect(store.load(worktreePath)).toBeNull();
    expect(store.summary(worktreePath)).toBeNull();
  });

  it("reports a later run's result after an earlier run produced none", () => {
    const store = createSessionStore(commonDir, system());
    start(store);
    processes.clear();
    expect(store.summary(worktreePath)?.lastResult?.isError).toBe(true);

    const resumed = store.resume({
      worktreePath,
      message: "retry",
      autoMode: true,
      env: { PATH: "/bin" },
    });
    expect(resumed.ok).toBe(true);
    finishRun(store, { is_error: false, result: "Done" });
    expect(store.summary(worktreePath)?.lastResult).toEqual({
      isError: false,
      summary: "Done",
    });
  });

  it("resumes headless with the same session id and appends a run", () => {
    const sys = system();
    const store = createSessionStore(commonDir, sys);
    start(store);
    finishRun(store, { is_error: false, result: "OK" });

    const resumed = store.resume({
      worktreePath,
      message: "Say DONE",
      autoMode: false,
      env: {},
    });
    expect(resumed.ok && resumed.value).toMatchObject({
      sessionId: "11111111-2222-3333-4444-555555555555",
      runs: 2,
      pid: 1001,
    });
    expect(vi.mocked(sys.spawnDetached).mock.calls[1]?.[0].args).toEqual(
      buildHeadlessArgs({
        sessionId: "11111111-2222-3333-4444-555555555555",
        resume: true,
        autoMode: false,
        model: "sonnet",
      }),
    );
    expect(
      readFileSync(join(store.dir(worktreePath), "prompt-2.md"), "utf-8"),
    ).toBe("Say DONE");
  });

  it("refuses to resume or attach while the session is running", async () => {
    const sys = system();
    const store = createSessionStore(commonDir, sys);
    start(store);
    const resumed = store.resume({
      worktreePath,
      message: "again",
      autoMode: false,
      env: {},
    });
    expect(resumed.ok).toBe(false);
    if (!resumed.ok) {
      expect(resumed.error.code).toBe("SESSION_RUNNING");
      expect(resumed.error.message).toContain(
        `tail -f ${store.logPath(worktreePath)}`,
      );
    }
    const attached = await store.attach({
      worktreePath,
      autoMode: false,
      env: {},
    });
    expect(attached.ok).toBe(false);
    expect(sys.spawnInteractive).not.toHaveBeenCalled();
  });

  it("errors clearly when no session is recorded", () => {
    const store = createSessionStore(commonDir, system());
    const resumed = store.resume({
      worktreePath,
      message: "hi",
      autoMode: false,
      env: {},
    });
    expect(resumed.ok).toBe(false);
    if (!resumed.ok) expect(resumed.error.code).toBe("SESSION_NOT_FOUND");
  });

  it("attaches interactively in the worktree and records the pid", async () => {
    const sys = system();
    const store = createSessionStore(commonDir, sys);
    start(store);
    processes.clear();
    const attached = await store.attach({
      worktreePath,
      autoMode: true,
      env: { A: "1" },
    });
    expect(attached).toEqual({
      ok: true,
      value: {
        sessionId: "11111111-2222-3333-4444-555555555555",
        exitCode: 0,
      },
    });
    expect(sys.spawnInteractive).toHaveBeenCalledWith(
      {
        command: "claude",
        args: [
          "--resume",
          "11111111-2222-3333-4444-555555555555",
          "--permission-mode",
          "auto",
          "--model",
          "sonnet",
        ],
        cwd: worktreePath,
        env: { A: "1" },
      },
      expect.any(Function),
    );
    expect(store.load(worktreePath)?.pid).toBe(9999);
  });

  it("fails when claude cannot be spawned", () => {
    const sys = system();
    vi.mocked(sys.spawnDetached).mockReturnValue(undefined);
    const store = createSessionStore(commonDir, sys);
    const started = start(store);
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.error.code).toBe("SESSION_START_FAILED");
  });

  it("stops a running session and escalates to SIGKILL if needed", async () => {
    const sys = system();
    const store = createSessionStore(commonDir, sys);
    const started = start(store);
    if (!started.ok) throw started.error;

    expect(await store.stop(started.value)).toBe(true);
    expect(sys.kill).toHaveBeenCalledWith(1000, "SIGTERM");
    expect(sys.kill).not.toHaveBeenCalledWith(1000, "SIGKILL");

    processes.set(1000, `claude -p --session-id ${SESSION_ID}`);
    vi.mocked(sys.kill).mockImplementation(() => undefined);
    await store.stop(started.value);
    expect(sys.kill).toHaveBeenCalledWith(1000, "SIGKILL");
  });

  it("removes session state", () => {
    const store = createSessionStore(commonDir, system());
    start(store);
    const dir = store.dir(worktreePath);
    store.removeDir(dir);
    expect(existsSync(dir)).toBe(false);
  });
});

describe("resolveHeadless", () => {
  const agent = { CLAUDECODE: "1" };

  it("defaults to headless for a plan when an agent is the caller", () => {
    expect(
      resolveHeadless({
        headless: undefined,
        open: undefined,
        hasPlan: true,
        env: agent,
      }),
    ).toBe(true);
  });

  it("stays interactive for a human caller", () => {
    expect(
      resolveHeadless({
        headless: undefined,
        open: undefined,
        hasPlan: true,
        env: {},
      }),
    ).toBe(false);
  });

  it("stays interactive without a plan or with --open", () => {
    expect(
      resolveHeadless({
        headless: undefined,
        open: undefined,
        hasPlan: false,
        env: agent,
      }),
    ).toBe(false);
    expect(
      resolveHeadless({
        headless: undefined,
        open: true,
        hasPlan: true,
        env: agent,
      }),
    ).toBe(false);
  });

  it("lets an explicit flag win", () => {
    expect(
      resolveHeadless({
        headless: false,
        open: undefined,
        hasPlan: true,
        env: agent,
      }),
    ).toBe(false);
    expect(
      resolveHeadless({
        headless: true,
        open: undefined,
        hasPlan: true,
        env: {},
      }),
    ).toBe(true);
  });
});
