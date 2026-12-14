import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { type Result, err, ok } from "../utils/result.js";
import { CliError, ErrorCode } from "./errors.js";
import { getRepoId } from "./git.js";
import { canonicalize } from "./worktreeRoot.js";

export interface SessionRecord {
  readonly sessionId: string;
  readonly cwd: string;
  readonly pid: number | null;
  readonly model: string | null;
  readonly runs: number;
  readonly resultsBeforeRun: number;
  readonly startedAt: string;
  readonly lastRunAt: string;
}

export type LaunchedSession = SessionRecord & { readonly pid: number };

export interface SessionSummary {
  readonly state: "running" | "stopped";
  readonly sessionId: string;
  readonly runs: number;
  readonly lastRunAt: string;
  readonly lastResult: {
    readonly isError: boolean;
    readonly summary: string;
  } | null;
}

export interface DetachedSpawnRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stdinPath: string;
  readonly stdoutPath: string;
  readonly stderrPath: string;
}

export interface InteractiveSpawnRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

export interface SessionSystem {
  readonly spawnDetached: (request: DetachedSpawnRequest) => number | undefined;
  readonly spawnInteractive: (
    request: InteractiveSpawnRequest,
    onStart: (pid: number) => void,
  ) => Promise<number>;
  readonly processCommand: (pid: number) => string | undefined;
  readonly kill: (pid: number, signal: NodeJS.Signals) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => Date;
  readonly uuid: () => string;
}

const SUMMARY_LENGTH = 120;
const STOP_TIMEOUT_MS = 5_000;
const STOP_POLL_MS = 100;

const spawnDetached = (request: DetachedSpawnRequest): number | undefined => {
  const stdin = openSync(request.stdinPath, "r");
  const stdout = openSync(request.stdoutPath, "a");
  const stderr = openSync(request.stderrPath, "a");
  try {
    const child = spawn(request.command, [...request.args], {
      cwd: request.cwd,
      env: request.env,
      detached: true,
      stdio: [stdin, stdout, stderr],
    });
    child.on("error", () => undefined);
    child.unref();
    return child.pid;
  } finally {
    closeSync(stdin);
    closeSync(stdout);
    closeSync(stderr);
  }
};

const spawnInteractive = (
  request: InteractiveSpawnRequest,
  onStart: (pid: number) => void,
): Promise<number> =>
  new Promise((resolve, reject) => {
    const child = spawn(request.command, [...request.args], {
      cwd: request.cwd,
      env: request.env,
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("spawn", () => {
      if (child.pid !== undefined) onStart(child.pid);
    });
    child.on("close", (code) => resolve(code ?? 1));
  });

const processCommand = (pid: number): string | undefined => {
  const ps = spawnSync("ps", ["-o", "command=", "-p", String(pid)], {
    encoding: "utf-8",
  });
  return ps.status === 0 ? ps.stdout.trim() : undefined;
};

// Detached children lead their own process group, so signalling the group
// also reaches the tools Claude spawned.
const kill = (pid: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
};

export const defaultSessionSystem: SessionSystem = {
  spawnDetached,
  spawnInteractive,
  processCommand,
  kill,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => new Date(),
  uuid: randomUUID,
};

export const claudeEnv = (
  base: NodeJS.ProcessEnv,
  extra: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv => {
  const { CLAUDECODE: _, ...env } = { ...base, ...extra };
  return env;
};

// Claude Code sets CLAUDECODE=1 in every shell it runs, so wtr knows an agent called it.
export const isAgentCaller = (env: NodeJS.ProcessEnv): boolean =>
  env.CLAUDECODE === "1";

export const resolveHeadless = (options: {
  readonly headless: boolean | undefined;
  readonly open: boolean | undefined;
  readonly hasPlan: boolean;
  readonly env: NodeJS.ProcessEnv;
}): boolean =>
  options.headless ??
  (options.hasPlan && !options.open && isAgentCaller(options.env));

const claudeFlags = (options: {
  readonly autoMode: boolean;
  readonly model: string | null;
}): string[] => [
  ...(options.autoMode ? ["--permission-mode", "auto"] : []),
  ...(options.model ? ["--model", options.model] : []),
];

export const buildHeadlessArgs = (options: {
  readonly sessionId: string;
  readonly resume: boolean;
  readonly autoMode: boolean;
  readonly model: string | null;
}): string[] => [
  "-p",
  options.resume ? "--resume" : "--session-id",
  options.sessionId,
  "--output-format",
  "json",
  ...claudeFlags(options),
];

export const buildInteractiveResumeArgs = (options: {
  readonly sessionId: string;
  readonly autoMode: boolean;
  readonly model: string | null;
}): string[] => ["--resume", options.sessionId, ...claudeFlags(options)];

// Git names each linked worktree's admin dir uniquely (.git/worktrees/<name>),
// so it is a stable id even when two worktrees share a directory name.
export const worktreeSessionKey = (worktreePath: string): string => {
  try {
    const dotGit = readFileSync(join(worktreePath, ".git"), "utf-8");
    const match = /^gitdir:\s*(.+)$/m.exec(dotGit);
    if (match?.[1]) return basename(match[1].trim());
  } catch {
    // not a linked worktree checkout; fall back to the directory name
  }
  return basename(worktreePath);
};

const summarize = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > SUMMARY_LENGTH
    ? `${flat.slice(0, SUMMARY_LENGTH - 1)}…`
    : flat;
};

export interface SessionStore {
  readonly root: string;
  readonly dir: (worktreePath: string) => string;
  readonly logPath: (worktreePath: string) => string;
  readonly load: (worktreePath: string) => SessionRecord | null;
  readonly isRunning: (record: SessionRecord) => boolean;
  readonly summary: (worktreePath: string) => SessionSummary | null;
  readonly start: (options: {
    readonly worktreePath: string;
    readonly prompt: string;
    readonly model: string | null;
    readonly autoMode: boolean;
    readonly env: NodeJS.ProcessEnv;
  }) => Result<LaunchedSession, CliError>;
  readonly resume: (options: {
    readonly worktreePath: string;
    readonly message: string;
    readonly autoMode: boolean;
    readonly env: NodeJS.ProcessEnv;
  }) => Result<LaunchedSession, CliError>;
  readonly attach: (options: {
    readonly worktreePath: string;
    readonly autoMode: boolean;
    readonly env: NodeJS.ProcessEnv;
  }) => Promise<
    Result<{ readonly sessionId: string; readonly exitCode: number }, CliError>
  >;
  readonly stop: (record: SessionRecord) => Promise<boolean>;
  readonly removeDir: (sessionDir: string) => void;
}

export const createSessionStore = (
  commonDir: string,
  system: SessionSystem = defaultSessionSystem,
): SessionStore => {
  const root = join(commonDir, "wtr", "sessions");
  const dir = (worktreePath: string) =>
    join(root, worktreeSessionKey(worktreePath));
  const recordPath = (worktreePath: string) =>
    join(dir(worktreePath), "session.json");
  const runsPath = (worktreePath: string) =>
    join(dir(worktreePath), "runs.jsonl");
  const logPath = (worktreePath: string) =>
    join(dir(worktreePath), "session.log");

  const save = (record: SessionRecord): void =>
    writeFileSync(
      recordPath(record.cwd),
      `${JSON.stringify(record, null, 2)}\n`,
    );

  // A record left behind by a worktree that was removed outside wtr can share
  // a key with a new one at another path, so only trust a matching cwd.
  const load = (worktreePath: string): SessionRecord | null => {
    try {
      const record = JSON.parse(
        readFileSync(recordPath(worktreePath), "utf-8"),
      ) as SessionRecord;
      return canonicalize(record.cwd) === canonicalize(worktreePath)
        ? record
        : null;
    } catch {
      return null;
    }
  };

  // Every launch passes the session id in argv, so it tells this session's
  // process apart from an unrelated claude that later reuses the pid.
  const isRunning = (record: SessionRecord): boolean => {
    if (record.pid === null) return false;
    const command = system.processCommand(record.pid) ?? "";
    return command.includes("claude") && command.includes(record.sessionId);
  };

  const readRuns = (worktreePath: string): string[] => {
    try {
      return readFileSync(runsPath(worktreePath), "utf-8")
        .split("\n")
        .filter((line) => line.trim().length > 0);
    } catch {
      return [];
    }
  };

  const lastResult = (
    record: SessionRecord,
    running: boolean,
  ): SessionSummary["lastResult"] => {
    const lines = readRuns(record.cwd);
    if (!running && lines.length <= record.resultsBeforeRun) {
      return {
        isError: true,
        summary: summarize(
          `Run ${record.runs} produced no result; see ${logPath(record.cwd)}`,
        ),
      };
    }
    const last = lines.at(-1);
    if (!last) return null;
    try {
      const parsed = JSON.parse(last) as {
        is_error?: boolean;
        result?: unknown;
        subtype?: string;
      };
      return {
        isError: parsed.is_error === true,
        summary: summarize(
          typeof parsed.result === "string"
            ? parsed.result
            : (parsed.subtype ?? ""),
        ),
      };
    } catch {
      return { isError: true, summary: summarize(last) };
    }
  };

  const summary = (worktreePath: string): SessionSummary | null => {
    const record = load(worktreePath);
    if (!record) return null;
    const running = isRunning(record);
    return {
      state: running ? "running" : "stopped",
      sessionId: record.sessionId,
      runs: record.runs,
      lastRunAt: record.lastRunAt,
      lastResult: lastResult(record, running),
    };
  };

  const launch = (
    record: SessionRecord,
    prompt: string,
    resume: boolean,
    options: { readonly autoMode: boolean; readonly env: NodeJS.ProcessEnv },
  ): Result<LaunchedSession, CliError> => {
    const sessionDir = dir(record.cwd);
    mkdirSync(sessionDir, { recursive: true });
    const run = record.runs + 1;
    const promptPath = join(sessionDir, `prompt-${run}.md`);
    writeFileSync(promptPath, prompt);
    const runs = runsPath(record.cwd);
    if (existsSync(runs) && !readFileSync(runs, "utf-8").endsWith("\n")) {
      appendFileSync(runs, "\n");
    }
    const resultsBeforeRun = readRuns(record.cwd).length;
    appendFileSync(
      logPath(record.cwd),
      `--- run ${run} ${system.now().toISOString()} ---\n`,
    );
    const pid = system.spawnDetached({
      command: "claude",
      args: buildHeadlessArgs({
        sessionId: record.sessionId,
        resume,
        autoMode: options.autoMode,
        model: record.model,
      }),
      cwd: record.cwd,
      env: options.env,
      stdinPath: promptPath,
      stdoutPath: runs,
      stderrPath: logPath(record.cwd),
    });
    if (pid === undefined) {
      return err(
        new CliError("Failed to start claude. Is it installed and on PATH?", {
          code: ErrorCode.SESSION_START_FAILED,
        }),
      );
    }
    const launched: LaunchedSession = {
      ...record,
      pid,
      runs: run,
      resultsBeforeRun,
      lastRunAt: system.now().toISOString(),
    };
    save(launched);
    return ok(launched);
  };

  const requireStopped = (
    worktreePath: string,
  ): Result<SessionRecord, CliError> => {
    const record = load(worktreePath);
    if (!record) {
      return err(
        new CliError(`No Claude session recorded for ${worktreePath}`, {
          code: ErrorCode.SESSION_NOT_FOUND,
        }),
      );
    }
    if (isRunning(record)) {
      return err(
        new CliError(
          `Session is still running (pid ${record.pid}). Follow it with: tail -f ${logPath(worktreePath)}`,
          {
            code: ErrorCode.SESSION_RUNNING,
            details: { pid: record.pid, log: logPath(worktreePath) },
          },
        ),
      );
    }
    return ok(record);
  };

  return {
    root,
    dir,
    logPath,
    load,
    isRunning,
    summary,
    start: ({ worktreePath, prompt, model, autoMode, env }) => {
      const now = system.now().toISOString();
      return launch(
        {
          sessionId: system.uuid(),
          cwd: worktreePath,
          pid: null,
          model,
          runs: 0,
          resultsBeforeRun: 0,
          startedAt: now,
          lastRunAt: now,
        },
        prompt,
        false,
        { autoMode, env },
      );
    },
    resume: ({ worktreePath, message, autoMode, env }) => {
      const record = requireStopped(worktreePath);
      if (!record.ok) return record;
      return launch(record.value, message, true, { autoMode, env });
    },
    attach: async ({ worktreePath, autoMode, env }) => {
      const record = requireStopped(worktreePath);
      if (!record.ok) return record;
      try {
        const code = await system.spawnInteractive(
          {
            command: "claude",
            args: buildInteractiveResumeArgs({
              sessionId: record.value.sessionId,
              autoMode,
              model: record.value.model,
            }),
            cwd: worktreePath,
            env,
          },
          (pid) => save({ ...record.value, pid }),
        );
        return ok({ sessionId: record.value.sessionId, exitCode: code });
      } catch (error) {
        return err(
          new CliError(
            `Failed to start claude: ${error instanceof Error ? error.message : String(error)}`,
            { code: ErrorCode.SESSION_START_FAILED, cause: error },
          ),
        );
      }
    },
    stop: async (record) => {
      if (!isRunning(record) || record.pid === null) return false;
      system.kill(record.pid, "SIGTERM");
      for (let waited = 0; waited < STOP_TIMEOUT_MS; waited += STOP_POLL_MS) {
        await system.sleep(STOP_POLL_MS);
        if (!isRunning(record)) return true;
      }
      system.kill(record.pid, "SIGKILL");
      return true;
    },
    removeDir: (sessionDir) => {
      if (existsSync(sessionDir)) {
        rmSync(sessionDir, { recursive: true, force: true });
      }
    },
  };
};

export const openSessionStore = async (
  cwd?: string,
  system: SessionSystem = defaultSessionSystem,
): Promise<SessionStore> => createSessionStore(await getRepoId(cwd), system);
