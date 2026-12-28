// One instance per workspace. Removed IDs remain reserved.
export function memory() {
  const objects = new Map();
  const blobs = new Map();
  let view = 0;
  return {
    version: () => view,
    has: (key) => objects.has(key),
    get: (key) => structuredClone(objects.get(key)),
    hasContent: (key) => blobs.has(key),
    bytes: (key) => blobs.get(key)?.slice(),
    *entries() {
      for (const [id, item] of objects) {
        if (item) yield { id, revision: item.revision };
      }
    },
    // Used only on the unpublished transfer destination.
    putContent(hash, bytes) {
      blobs.set(hash, bytes);
      view++;
    },
    put(item, staged) {
      for (const [hash, bytes] of staged) blobs.set(hash, bytes);
      objects.set(item.id, structuredClone(item));
      view++;
    },
    remove(key) {
      objects.set(key, null);
      view++;
    },
    close() {
      objects.clear();
      blobs.clear();
    },
  };
}
