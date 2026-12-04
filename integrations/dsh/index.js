import Schema from '@deepseek-ai/schemastery'
import { applyBridge } from './router.js'

const executablePath = process.platform === 'win32'
  ? /^(?:(?:[\\/]|[a-zA-Z]:[\\/])[^\p{Cc}\p{Cs}]*|)$/u
  : /^(?:\/[^\p{Cc}\p{Cs}]*|)$/u

export const Config = Schema.object({
  enabled: Schema.boolean().default(false).volatile().description('Route eligible questions to AskHuman.'),
  confirmStop: Schema.boolean().default(false).volatile()
    .description('Wait for an AskHuman reply when an eligible agent is about to end a turn.'),
  executable: Schema.string().pattern(executablePath).default('').volatile()
    .description('Leave blank to find AskHuman on the Host PATH, or enter an absolute path to override it.'),
  sessionIds: Schema.array(Schema.string().required()).default(undefined).volatile()
    .description('Omit or use null for all eligible sessions. An empty list matches none.'),
})

export const inject = ['agents', 'fs', 'subprocess', 'workingDirectory']

export function apply(ctx, config) {
  applyBridge(ctx, {
    getTakeover: () => ({
      enabled: config.enabled.get(),
      sessionIds: config.sessionIds.get() ?? null,
      confirmStop: config.confirmStop.get(),
    }),
    getExecutable: () => config.executable.get(),
  })
}
