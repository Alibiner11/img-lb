/** Serialize saves so an older autosave cannot finish after a newer explicit save. */
export function serialSaver<T>(save: (document: T) => Promise<T>) {
  let pending: Promise<unknown> = Promise.resolve()
  const enqueue = (document: T): Promise<T> => {
    const result = pending.catch(() => undefined).then(() => save(document))
    pending = result
    return result
  }
  return Object.assign(enqueue, { flush: () => pending })
}
