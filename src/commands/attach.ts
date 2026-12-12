import { readFileSync } from "node:fs";
import { Command } from "commander";
import { runCliAction } from "../cliRuntime.js";
import { CliError, ErrorCode } from "../core/errors.js";
import { claudeEnv, openSessionStore } from "../core/session.js";
import { buildWorktreeEnv } from "../core/terminal.js";
import { formatPath } from "../output/formatter.js";
import {
  requireConfig,
  requireGitRepository,
  requireRepoRoot,
  requireWorktrees,
  resolveWorktreeTarget,
} from "./shared.js";

type AttachOutcome =
  | {
      readonly mode: "headless";
      readonly path: string;
      readonly sessionId: string;
      readonly pid: number;
      readonly run: number;
      readonly log: string;
    }
  | {
      readonly mode: "interactive";
      readonly path: string;
      readonly sessionId: string;
      readonly exitCode: number;
    };

export const createAttachCommand = (): Command =>
  new Command("attach")
    .description(
      "Resume a worktree's Claude session: interactively, or headless with --message",
    )
    .argument(
      "[path-or-id]",
      "Worktree path, directory name, or # from `wtr ls`",
    )
    .option(
      "-m, --message <text>",
      "Resume headless in the background with this message",
    )
    .option(
      "--message-file <path>",
      "Resume headless in the background with a message read from a file",
    )
    .option("--json", "Output as JSON")
    .action(async (identifier: string | undefined, options) => {
      await runCliAction<AttachOutcome>({
        json: options.json ?? false,
        action: async (reporter) => {
          const message: string | undefined = options.messageFile
            ? readFileSync(options.messageFile, "utf-8")
            : options.message;
          if (message === undefined && options.json) {
            throw new CliError(
              "Interactive attach needs a terminal; pass --message or --message-file with --json",
              { code: ErrorCode.INVALID_ARGUMENTS },
            );
          }
          requireGitRepository();
          const config = requireConfig(await requireRepoRoot());
          const worktree = await resolveWorktreeTarget({
            worktrees: await requireWorktrees(),
            identifier,
            reporter,
          });
          const sessions = await openSessionStore();
          const env = claudeEnv(
            process.env,
            buildWorktreeEnv({ path: worktree.path, branch: worktree.branch }),
          );
          const autoMode = config.terminal.autoMode;

          if (message !== undefined) {
            const resumed = sessions.resume({
              worktreePath: worktree.path,
              message,
              autoMode,
              env,
            });
            if (!resumed.ok) throw resumed.error;
            return {
              mode: "headless",
              path: worktree.path,
              sessionId: resumed.value.sessionId,
              pid: resumed.value.pid,
              run: resumed.value.runs,
              log: sessions.logPath(worktree.path),
            };
          }

          const attached = await sessions.attach({
            worktreePath: worktree.path,
            autoMode,
            env,
          });
          if (!attached.ok) throw attached.error;
          return {
            mode: "interactive",
            path: worktree.path,
            ...attached.value,
          };
        },
        renderHuman: (outcome, reporter) => {
          if (outcome.mode === "headless") {
            reporter.success(
              `Resumed session ${outcome.sessionId} in ${formatPath(outcome.path)} (run ${outcome.run}, pid ${outcome.pid})`,
            );
            reporter.info(`Follow it: tail -f ${outcome.log}`);
          }
        },
        exitCode: (outcome) =>
          outcome.mode === "interactive" ? outcome.exitCode : 0,
      });
    });
