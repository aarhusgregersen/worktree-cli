import Table from "cli-table3";
import { Command } from "commander";
import pc from "picocolors";
import { runCliAction, unwrapCli } from "../cliRuntime.js";
import {
  getCommitsAhead,
  getDefaultBranch,
  getLastCommitDate,
} from "../core/branch.js";
import { type PrInfo, getPrsForBranches } from "../core/gh.js";
import { type SessionSummary, openSessionStore } from "../core/session.js";
import {
  type DiffStat,
  getClaudeCwds,
  getDiffStat,
  hasUncommittedChanges,
  isBranchPushed,
  isClaudeActive,
} from "../core/status.js";
import { formatBranch } from "../output/formatter.js";
import { requireGitRepository, requireWorktrees } from "./shared.js";

interface StatusItem {
  readonly path: string;
  readonly branch: string | undefined;
  readonly isMain: boolean;
  readonly head: string;
  readonly ahead: number;
  readonly diff: DiffStat;
  readonly dirty: boolean;
  readonly untrackedCount: number;
  readonly pushed: boolean;
  readonly pr: PrInfo | null;
  readonly claude: boolean;
  readonly session: SessionSummary | null;
  readonly lastCommit: string;
}

const formatSession = (session: SessionSummary | null): string => {
  if (!session) return pc.dim("--");
  if (session.state === "running") return pc.green("running");
  if (session.lastResult?.isError) return pc.red("stopped (error)");
  return pc.dim("stopped");
};

const PR_CACHE_MAX_AGE_MS = 60_000;

const EMPTY_DIFF: DiffStat = { filesChanged: 0, insertions: 0, deletions: 0 };

export const createStatusCommand = (): Command =>
  new Command("status")
    .alias("st")
    .description("Show enriched status of all worktrees")
    .option("--json", "Output as JSON")
    .option("-a, --all", "Include main worktree")
    .option("--no-pr", "Skip PR lookups")
    .option("--refresh", "Bypass the PR cache and fetch fresh PR status")
    .action(async (options) => {
      await runCliAction<readonly StatusItem[]>({
        json: options.json ?? false,
        action: async () => {
          requireGitRepository();
          const all = await requireWorktrees();
          const worktrees = options.all
            ? all
            : all.filter((worktree) => !worktree.isMain);
          const branches = worktrees.flatMap((worktree) =>
            !worktree.isMain && worktree.branch ? [worktree.branch] : [],
          );
          const [defaultBranch, claudeCwds, prs, sessions] = await Promise.all([
            getDefaultBranch(),
            getClaudeCwds(),
            options.pr !== false
              ? getPrsForBranches(branches, {
                  maxAgeMs: options.refresh ? 0 : PR_CACHE_MAX_AGE_MS,
                })
              : new Map<string, PrInfo | null>(),
            openSessionStore(),
          ]);
          return Promise.all(
            worktrees.map(async (worktree): Promise<StatusItem> => {
              if (worktree.isMain || !worktree.branch) {
                return {
                  path: worktree.path,
                  branch: worktree.branch,
                  isMain: worktree.isMain,
                  head: worktree.head,
                  ahead: 0,
                  diff: EMPTY_DIFF,
                  dirty: false,
                  untrackedCount: 0,
                  pushed: false,
                  pr: null,
                  claude: false,
                  session: null,
                  lastCommit: "",
                };
              }
              const [ahead, diff, status, pushed, lastCommit] =
                await Promise.all([
                  getCommitsAhead(worktree.branch, defaultBranch),
                  getDiffStat(worktree.branch, defaultBranch),
                  hasUncommittedChanges(worktree.path),
                  isBranchPushed(worktree.branch),
                  getLastCommitDate("%cr", worktree.path),
                ]);
              return {
                path: worktree.path,
                branch: worktree.branch,
                isMain: false,
                head: worktree.head,
                ahead,
                diff: unwrapCli(diff),
                dirty: unwrapCli(status).dirty,
                untrackedCount: unwrapCli(status).untrackedCount,
                pushed,
                pr: prs.get(worktree.branch) ?? null,
                claude: isClaudeActive(claudeCwds, worktree.path),
                session: sessions.summary(worktree.path),
                lastCommit,
              };
            }),
          );
        },
        renderHuman: (items) => {
          if (items.length === 0) {
            console.log("No worktrees found.");
            return;
          }
          const table = new Table({
            head: [
              pc.bold("#"),
              pc.bold("Branch"),
              pc.bold("Ahead"),
              pc.bold("Changes"),
              pc.bold("Dirty"),
              pc.bold("Pushed"),
              pc.bold("PR"),
              pc.bold("Claude"),
              pc.bold("Session"),
              pc.bold("Activity"),
            ],
            style: { head: [], border: ["dim"] },
          });
          items.forEach((item, index) => {
            table.push([
              pc.dim(String(index + 1)),
              item.branch ? formatBranch(item.branch) : pc.dim("detached"),
              item.ahead > 0 ? String(item.ahead) : pc.dim("0"),
              item.diff.filesChanged > 0
                ? `+${item.diff.insertions}/-${item.diff.deletions}`
                : pc.dim("--"),
              item.dirty ? pc.yellow("Yes") : pc.dim("No"),
              item.pushed ? pc.green("Yes") : pc.dim("No"),
              item.pr
                ? `#${item.pr.number} ${item.pr.state.toLowerCase()}`
                : pc.dim("--"),
              item.claude ? pc.green("Active") : pc.dim("--"),
              formatSession(item.session),
              item.lastCommit || pc.dim("--"),
            ]);
          });
          console.log(table.toString());
          items.forEach((item, index) => {
            if (item.session?.state !== "stopped" || !item.session.lastResult) {
              return;
            }
            const marker = item.session.lastResult.isError
              ? pc.red("✗")
              : pc.green("✓");
            console.log(
              `${pc.dim(`#${index + 1}`)} ${marker} ${item.session.lastResult.summary}`,
            );
          });
        },
      });
    });
