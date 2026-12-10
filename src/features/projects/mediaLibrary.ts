import type { LocalMediaLibraryAsset } from '../../bridge/projectBridge'

export type MediaLibrarySaveInput = Omit<LocalMediaLibraryAsset, 'savedAt'> & { savedAt?: string }

/**
 * A library is a catalog of project-local asset IDs, not a second copy of each
 * media file. An asset can be saved many times from its node toolbar without
 * creating duplicate entries or duplicate bytes on disk.
 */
export function saveMediaLibraryAsset(
  current: LocalMediaLibraryAsset[] | undefined,
  input: MediaLibrarySaveInput,
  now = String(Date.now()),
): { assets: LocalMediaLibraryAsset[]; added: boolean } {
  const assets = current ?? []
  if (assets.some((asset) => asset.assetId === input.assetId)) return { assets, added: false }
  return {
    assets: [...assets, { ...input, savedAt: input.savedAt ?? now }],
    added: true,
  }
}
