/**
 * `@level0000x/memory-mcp` —— MCP 前端。
 *
 * 一个 MCP 服务，把统一后端（`@level0000x/memory-core`）暴露成
 * JSON-RPC/stdio 接口，供任何 MCP 客户端使用。
 *
 * @module memory-mcp
 */

export { defaultMemoryHome, HOME_DIR_NAME, LEGACY_DIR_NAME } from './home.js'
export { resolveCoreModule } from './core-module.js'
export {
  MCP_CAPACITY,
  SERVER_NAME,
  SERVER_VERSION,
  createMcpService,
  serve,
} from './server/index.js'
export { buildTools } from './server/tools.js'
export {
  DEFAULT_PROTOCOL_VERSION,
  PROTOCOL_VERSIONS,
  RPC_ERRORS,
  JsonRpcError,
  McpServer,
  errorResponse,
  resultResponse,
  runStdioServer,
} from './server/jsonrpc.js'
export { SERVER_INSTRUCTIONS, STATIC_RESOURCES, instructionsHash, readResource } from './server/instructions.js'

// ── harness 前端（profile → 产物 → 安装 → doctor）──
export {
  DISCOVERY_KINDS,
  DSH_PROFILE,
  INSTRUCTION_CHANNELS,
  LIFECYCLE_KINDS,
  TIERS,
  TRANSPORT_KINDS,
  VERIFY_KINDS,
  capacityOf,
  loadProfile,
  renderToolName,
  validateProfile,
} from './harness/profile.js'
export { compileArtifacts, emitCordisPatch, emitManifest, sha256, yamlScalar } from './harness/emit.js'
export {
  fileFingerprint,
  install,
  stripManagedBlock,
  uninstall,
  wrapManagedBlock,
} from './harness/install.js'
export { CHECK_STATUS, checkToolNames, inProcessHandshake, runDoctor } from './harness/doctor.js'
