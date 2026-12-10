export function newId(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}`
}
