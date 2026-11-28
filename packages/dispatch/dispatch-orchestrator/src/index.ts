export type {
  AgentMcpRunnerConfig,
  ChildExitInfo,
  DispatchTaskStatus,
  DispatchUsageReport,
  DispatchUsageSummary,
  IDispatchAgentRunner,
  IMcpToolClient,
  McpCallToolResult,
  McpContentBlock,
  RealUsageTurn,
  SynthesizedTurn,
} from './lib/agent-runner.js';
export { AgentMcpRunner, AgentMcpToolError, AgentMcpUnavailableError, usageToTurns } from './lib/agent-runner.js';

export type {
  MockAgentRunnerOptions,
  MockTaskResult,
} from './lib/mock-agent-runner.js';
export { MockAgentRunner } from './lib/mock-agent-runner.js';

export type {
  ClockFn,
  IdFactoryFn,
  SleepFn,
  PollConfig,
  GuardExecResult,
  GuardExecFn,
  IOrchestratorIoPlugin,
  IOrchestratorGitnexusPlugin,
  ICalibrationPlaceholder,
  IOptimizerLike,
  OrchestratorDeps,
  MilestoneGuardOutcome,
  DispatchedUnitSummary,
  CycleResult,
  PollOutcome,
  FsOpDecision,
  FsOpPolicyFn,
} from './lib/orchestrator.js';
export {
  orchestrateCycle,
  orchestrate,
  reconcileTurns,
  DEFAULT_B_PER_TIER,
  DEFAULT_CONTEXT_WINDOW_PER_TIER,
  DEFAULT_POLL,
  DEFAULT_GUARD_TIMEOUT_MS,
  DEFAULT_MAX_CYCLES,
  POLL_TERMINAL_STATUSES,
  FS_DESTRUCTIVE_ACTIONS,
  pollUntilTerminal,
} from './lib/orchestrator.js';

export type { LivenessConfig, LivenessState, NowMsFn } from './lib/liveness.js';
export { LivenessMonitor } from './lib/liveness.js';

export type {
  AcquireOptions,
  DispatchLock,
  ReapedChild,
  ReapReason,
  ReaperConfig,
} from './lib/process-guard.js';
export {
  acquireDispatchLock,
  ChildReaper,
  DuplicateDispatchError,
  pidAlive,
  psRssBytes,
} from './lib/process-guard.js';
