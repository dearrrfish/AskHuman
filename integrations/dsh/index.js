import { isAbsolute } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { applyBridge } from './router.js'

export const Config = Schema.object({
  enabled: Schema.boolean().default(false).description('Route eligible questions to AskHuman.'),
  confirmStop: Schema.boolean().default(false)
    .description('Wait for an AskHuman reply when an eligible agent is about to end a turn.'),
  executable: Schema.string().description('Absolute path to the installed AskHuman executable.'),
  sessionIds: Schema.array(Schema.string().required()).default(undefined)
    .description('Omit for all eligible sessions. An empty list matches none.'),
})

export const inject = ['agents', 'fs', 'subprocess', 'workingDirectory']

export function apply(ctx, config) {
  const executable = config.executable
  if (executable !== undefined && executable !== '' && (typeof executable !== 'string'
    || !isAbsolute(executable) || !executable.isWellFormed() || /\p{Cc}/u.test(executable))) {
    throw new Error('AskHuman requires an absolute executable path.')
  }
  if (config.sessionIds !== undefined && !Array.isArray(config.sessionIds)) {
    throw new Error('AskHuman sessionIds must be an array of session IDs.')
  }
  if (config.enabled && (executable === undefined || executable === '')) {
    throw new Error('Set the absolute AskHuman executable path before enabling question routing.')
  }
  applyBridge(ctx, config)
}
