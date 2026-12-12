import { describe, expect, it, vi } from "vitest";
import {
  type LifecycleDependencies,
  cloneDatabaseForWorktree,
  defaultLifecycleDependencies,
  removeManagedWorktree,
  removeManagedWorktrees,
} from "../../src/core/lifecycle.js";
import type {
  SessionRecord,
  SessionStore,
} from "../../src/core/session.js";
import type { WorktreeInfo } from "../../src/core/worktree.js";
import { err, ok } from "../../src/utils/result.js";

const worktree: WorktreeInfo = {
  path: "/repo/feature",
  head: "abc",
  branch: "feature/test",
  isLocked: false,
  isPrunable: false,
  isMain: false,
  isDetached: false,
};

const sessionStore = (
  record: SessionRecord | null = null,
  running = false,
): SessionStore =>
  ({
    dir: vi.fn(() => "/repo/.git/wtr/sessions/feature"),
    load: vi.fn(() => record),
    isRunning: vi.fn(() => running),
    stop: vi.fn(async () => true),
    removeDir: vi.fn(),
  }) as unknown as SessionStore;

const runningSession: SessionRecord = {
  sessionId: "abc-123",
  cwd: worktree.path,
  pid: 4242,
  model: null,
  runs: 1,
  resultsBeforeRun: 0,
  startedAt: "2026-01-01T00:00:00.000Z",
  lastRunAt: "2026-01-01T00:00:00.000Z",
};

const dependencies = (
  sessions: SessionStore = sessionStore(),
): LifecycleDependencies => ({
  ...defaultLifecycleDependencies,
  readEnvFiles: vi.fn(() => []),
  findDatabaseUrl: vi.fn(() => ({
    file: ".env",
    key: "DATABASE_URL",
    url: "postgres://localhost/template",
  })),
  ensureWorktreeEnv: vi.fn(() => ok(true)),
  createDatabase: vi.fn(() => ok("template_wtr_feature_test")),
  updateDatabaseUrlInEnvFiles: vi.fn(() => ok([".env"])),
  writeWorktreeDb: vi.fn(() => ok(undefined)),
  restoreEnvDirectory: vi.fn(() => ok(undefined)),
  removeWorktreeDb: vi.fn(() => ok(undefined)),
  dropDatabase: vi.fn(() => ok(undefined)),
  readWorktreeDb: vi.fn(() => "template_wtr_feature_test"),
  getMainWorktreePath: vi.fn(async () => ok("/repo/main")),
  removeWorktree: vi.fn(async () => ok(undefined)),
  openSessionStore: vi.fn(async () => sessions),
});

describe("cloneDatabaseForWorktree", () => {
  it("owns the full successful provisioning workflow", () => {
    const deps = dependencies();
    const result = cloneDatabaseForWorktree(
      {
        worktreePath: worktree.path,
        mainPath: "/repo/main",
        branch: worktree.branch ?? "",
      },
      deps,
    );
    expect(result).toEqual({
      ok: true,
      value: {
        name: "template_wtr_feature_test",
        template: "template",
        updatedFiles: [".env"],
        copiedEnvFile: true,
      },
    });
    expect(deps.writeWorktreeDb).toHaveBeenCalledWith(
      worktree.path,
      "template_wtr_feature_test",
    );
  });

  it("restores env and drops the database when a post-create step fails", () => {
    const deps = dependencies();
    vi.mocked(deps.updateDatabaseUrlInEnvFiles).mockReturnValue(
      err(new Error("write failed")),
    );
    const result = cloneDatabaseForWorktree(
      {
        worktreePath: worktree.path,
        mainPath: "/repo/main",
        branch: worktree.branch ?? "",
      },
      deps,
    );
    expect(result.ok).toBe(false);
    expect(deps.restoreEnvDirectory).toHaveBeenCalled();
    expect(deps.dropDatabase).toHaveBeenCalledWith(
      "template_wtr_feature_test",
      expect.any(Object),
    );
  });

  it("reports an orphan when rollback cannot drop the database", () => {
    const deps = dependencies();
    vi.mocked(deps.writeWorktreeDb).mockReturnValue(
      err(new Error("marker failed")),
    );
    vi.mocked(deps.dropDatabase).mockReturnValue(err(new Error("drop failed")));
    const result = cloneDatabaseForWorktree(
      {
        worktreePath: worktree.path,
        mainPath: "/repo/main",
        branch: worktree.branch ?? "",
      },
      deps,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.details?.orphaned).toBe(true);
  });
});

describe("removeManagedWorktree", () => {
  it("preserves the worktree when database cleanup fails", async () => {
    const deps = dependencies();
    vi.mocked(deps.dropDatabase).mockReturnValue(
      err(new Error("database busy")),
    );
    const result = await removeManagedWorktree(
      { worktree, force: false },
      deps,
    );
    expect(result.ok).toBe(false);
    expect(deps.removeWorktree).not.toHaveBeenCalled();
    expect(deps.removeWorktreeDb).not.toHaveBeenCalled();
  });

  it("allows force removal and reports the orphan database", async () => {
    const deps = dependencies();
    vi.mocked(deps.dropDatabase).mockReturnValue(
      err(new Error("database busy")),
    );
    const result = await removeManagedWorktree({ worktree, force: true }, deps);
    expect(result).toEqual({
      ok: true,
      value: {
        path: worktree.path,
        branch: worktree.branch,
        removed: true,
        database: "template_wtr_feature_test",
        databaseDropped: false,
        orphanedDatabase: "template_wtr_feature_test",
      },
    });
  });

  it("continues a batch after an individual removal fails", async () => {
    const deps = dependencies();
    vi.mocked(deps.readWorktreeDb).mockReturnValue(undefined);
    vi.mocked(deps.removeWorktree).mockImplementation(async ({ path }) =>
      path.endsWith("/failed")
        ? err(new Error("remove failed"))
        : ok(undefined),
    );
    const failed = { ...worktree, path: "/repo/failed", branch: "failed" };
    const succeeded = {
      ...worktree,
      path: "/repo/succeeded",
      branch: "succeeded",
    };
    const results = await removeManagedWorktrees(
      [failed, succeeded],
      false,
      deps,
    );
    expect(results.map((result) => result.ok)).toEqual([false, true]);
    expect(deps.removeWorktree).toHaveBeenCalledTimes(2);
  });

  it("refuses to remove a worktree whose Claude session is running", async () => {
    const sessions = sessionStore(runningSession, true);
    const deps = dependencies(sessions);
    const result = await removeManagedWorktree(
      { worktree, force: false },
      deps,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("SESSION_RUNNING");
    expect(sessions.stop).not.toHaveBeenCalled();
    expect(deps.dropDatabase).not.toHaveBeenCalled();
    expect(deps.removeWorktree).not.toHaveBeenCalled();
    expect(sessions.removeDir).not.toHaveBeenCalled();
  });

  it("stops a running session on --force and removes its state", async () => {
    const sessions = sessionStore(runningSession, true);
    const deps = dependencies(sessions);
    vi.mocked(deps.readWorktreeDb).mockReturnValue(undefined);
    const result = await removeManagedWorktree({ worktree, force: true }, deps);
    expect(sessions.stop).toHaveBeenCalledWith(runningSession);
    expect(sessions.removeDir).toHaveBeenCalledWith(
      "/repo/.git/wtr/sessions/feature",
    );
    expect(result).toEqual({
      ok: true,
      value: {
        path: worktree.path,
        branch: worktree.branch,
        removed: true,
        sessionStopped: true,
      },
    });
  });

  it("keeps session state when the worktree removal fails", async () => {
    const sessions = sessionStore({ ...runningSession, pid: null });
    const deps = dependencies(sessions);
    vi.mocked(deps.readWorktreeDb).mockReturnValue(undefined);
    vi.mocked(deps.removeWorktree).mockResolvedValue(
      err(new Error("dirty")),
    );
    const result = await removeManagedWorktree(
      { worktree, force: false },
      deps,
    );
    expect(result.ok).toBe(false);
    expect(sessions.removeDir).not.toHaveBeenCalled();
  });
});
