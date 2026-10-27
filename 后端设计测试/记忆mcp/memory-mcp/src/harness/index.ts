/** Public API of the configurable harness frontend. */

export {
  compareVersions,
  expandTarget,
  loadProfile,
  profilesRoot,
  satisfiesRange,
  validateProfile,
} from './profile.ts'
export { planDelivery } from './planner.ts'
export { toYaml } from './emit/yaml.ts'
export {
  buildDshEntry,
  buildDshPatch,
  buildHooksEntry,
  buildHooksJson,
  HOOKS_ENTRY_ID,
  HOOKS_PLUGIN,
  instructionsPathFor,
} from './emit/dsh.ts'
export type { DshEntry, DshEntryOptions, DshPatch, DshPatchOptions } from './emit/dsh.ts'
export { buildMcpJson } from './emit/generic.ts'
export type { GenericMcpOptions } from './emit/generic.ts'
export { composeInstructions } from './emit/instructions.ts'
export { installHarness, uninstallHarness } from './install.ts'
export type { DumpConfigProbe, InstallOptions, InstallResult } from './install.ts'
export { runDoctor } from './doctor.ts'
export type { DoctorCheck, DoctorOptions, DoctorResult, DoctorRuntimeStats, DoctorStatus } from './doctor.ts'
