/**
 * 本仓库自有的 aibot-x-post 替代存根。
 *
 * 上游 dsh-bot 依赖专有包 aibot-x-post（"只允许作为 dsh-bot 的一部分安装和运行，不得再发布"），
 * 本项目要开源，因此不再包含该包：这里提供同名导出，所有 X 读写操作在调用时抛出明确的
 * "X 集成未包含" 错误，其余功能不受影响。见 packages/pod/VENDORING.md。
 */
export class XError extends Error {
  code: string
  constructor(code: string, message?: string) {
    super(message ?? 'X 集成未包含在本版本中（专有组件 aibot-x-post 已移除）')
    this.name = 'XError'
    this.code = code
  }
}
export const X_GUIDE = 'X（推特）读写功能未包含在本版本中。'
const unavailable = (what: string): never => { throw new XError('unavailable', 'X 集成未包含在本版本中，无法' + what) }

// 客户端 / 账号
export type XClient = any
export type XHost = any
export type XErrorCode = string
export type XAccountStatus = any
export type XCharge = any
export type XAsset = any
export type XMeter = any
export type XWrite = any
export type XMedia = any
export type XMediaInput = any
export type XRequest = { method: string; path: string; params?: unknown; headers?: unknown; data?: unknown; [key: string]: unknown }
export type JqInput = any

export async function connect(_host: XHost): Promise<XClient> { return unavailable('连接 X') }
export async function startedUp(_client: XClient, _timeoutMs: number): Promise<boolean> { return unavailable('检查 X 页面') }
export async function viewer(_client: XClient, _uid: unknown): Promise<any> { return unavailable('读取 X 账号') }
export function pageProblem(_path: string): string | undefined { return 'X 集成未包含在本版本中' }
export function pathProblem(_path: string): string | undefined { return 'X 集成未包含在本版本中' }
export function credentialProblem(_request: XRequest): string | undefined { return 'X 集成未包含在本版本中' }
export async function loadCatalog(): Promise<{ endpoints: [] }> { return { endpoints: [] } }
export function endpointLines(_catalog: unknown): string[] { return ['X 集成未包含在本版本中'] }
export function examples(_catalog: unknown, _path: string): any[] { return [] }
export function endpointName(_catalog: unknown, _path: string): string { return 'X' }
export function buildRequest(_catalog: unknown, input: { method: string; path: string; params?: unknown; headers?: unknown; data?: unknown }): XRequest {
  return { method: input.method, path: input.path, params: input.params, headers: input.headers, data: input.data }
}
export function isWrite(_request: XRequest): boolean { return false }
export function variablesOf(_request: XRequest): Record<string, unknown> { return {} }
export async function readChats(..._args: unknown[]): Promise<any> { return unavailable('读取 X 私信') }
export async function readChatMessages(..._args: unknown[]): Promise<any> { return unavailable('读取 X 私信') }
export function readErrors(_response: unknown): unknown[] { return [] }
export function fromErrors(_errors: unknown): string { return 'X 集成未包含在本版本中' }
export async function uploadMedia(..._args: unknown[]): Promise<unknown> { return unavailable('上传 X 媒体') }
export function detectMediaType(_input: XMediaInput): string { return 'image' }
