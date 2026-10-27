export interface ParsedArgs {
  command: string
  positionals: string[]
  flags: Record<string, string | boolean>
}

/**
 * Minimal argument parser: `--key value`, `--flag`, positionals. No dependency,
 * no abbreviations, no clustered short flags. Unknown flags are kept so each
 * command can reject what it does not understand.
 */
export function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {}
  const positionals: string[] = []
  let index = 0
  while (index < argv.length) {
    const token = argv[index]
    if (token.startsWith('--')) {
      const name = token.slice(2)
      if (!name) throw new Error('empty flag')
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[name] = next
        index += 2
      } else {
        flags[name] = true
        index += 1
      }
      continue
    }
    positionals.push(token)
    index += 1
  }
  const [command = 'help', ...rest] = positionals
  return { command, positionals: rest, flags }
}

export function flagString(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name]
  return typeof value === 'string' ? value : undefined
}

export function flagBoolean(flags: Record<string, string | boolean>, name: string): boolean {
  return flags[name] === true || flags[name] === 'true'
}
