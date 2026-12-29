// Public library surface. The apigen-generated CLI (`generate-cli` target)
// reads `./api.js` directly and does not go through this file — this is for
// TypeScript consumers who want to call the commands in-process, or import
// the DI'd core seams directly (e.g. to drive `run`/`calibrate` with an
// injected runner without going through the CLI at all).

export { validate, snapshot, optimize, eligible, status, run, calibrate, importAgents } from './api.js';

export type {
  CalibrationResult,
  MilestoneStatusEntry,
} from './lib/core.js';
export {
  importClaudeAgents,
  parsePersona,
} from './lib/import-agents.js';
export type {
  IAgentMcpToolCaller,
  IImportedPersona,
  IImportAgentsResult,
  IImportAgentsOptions,
} from './lib/import-agents.js';
export {
  assertModelTier,
  buildClient,
  buildDispatchSelfServer,
  buildProductionAgentMcpRunner,
  calibrateCore,
  DEFAULT_CALIBRATION_PATH,
  DEFAULT_RUN_DEBUG_DIR,
  eligibleCore,
  optimizeCore,
  resolveDispatchMcpServers,
  resolveProductionRunnerConfig,
  resolveProductionRunnerCwd,
  runCycleCore,
  snapshotCore,
  statusCore,
  validateCore,
} from './lib/core.js';
export type {
  ProductionRunnerOverrides,
  ResolveDispatchMcpServersOptions,
} from './lib/core.js';
export {
  formatStoreBanner,
  printStoreBanner,
  resolveStores,
  resolveStoresFromArgs,
  sandboxDirFromFlag,
} from './lib/stores.js';
export type {
  ResolvedStorePath,
  ResolvedStores,
  ResolveStoresOptions,
  SandboxOptions,
  StoreMode,
} from './lib/stores.js';
