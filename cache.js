// ============================================================================
// Bounded In-Memory Cache (JSON responses + Decoded Binary Image Buffers)
// Keeps Render free-tier memory footprint low while making repeat reads instant
// ============================================================================

const MAX_MEDIA_CACHE_BYTES = 45 * 1024 * 1024; // 45 MB ceiling for decoded images
const DEFAULT_JSON_TTL_MS = 5 * 60 * 1000;      // 5 minutes for list/hero JSON

const jsonStore = new Map();
const mediaStore = new Map();
let mediaBytesUsed = 0;

function getJsonCache(key) {
  const entry = jsonStore.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    jsonStore.delete(key);
    return null;
  }
  return entry.value;
}

function setJsonCache(key, value, ttlMs = DEFAULT_JSON_TTL_MS) {
  jsonStore.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function invalidatePrefix(prefix) {
  for (const key of jsonStore.keys()) {
    if (key.startsWith(prefix)) {
      jsonStore.delete(key);
    }
  }
}

function getMediaCache(key) {
  const entry = mediaStore.get(key);
  if (!entry) return null;
  // Refresh LRU order
  mediaStore.delete(key);
  mediaStore.set(key, entry);
  return entry;
}

function setMediaCache(key, entry) {
  const size = entry && entry.buffer ? entry.buffer.length : 0;
  if (size === 0 || size > 8 * 1024 * 1024) return; // Skip >8MB single items

  if (mediaStore.has(key)) {
    const prev = mediaStore.get(key);
    mediaBytesUsed -= prev.buffer.length;
    mediaStore.delete(key);
  }

  while (mediaBytesUsed + size > MAX_MEDIA_CACHE_BYTES && mediaStore.size > 0) {
    const oldestKey = mediaStore.keys().next().value;
    const oldest = mediaStore.get(oldestKey);
    mediaBytesUsed -= oldest.buffer.length;
    mediaStore.delete(oldestKey);
  }

  mediaStore.set(key, entry);
  mediaBytesUsed += size;
}

function invalidateMedia(key) {
  const prev = mediaStore.get(key);
  if (prev) {
    mediaBytesUsed -= prev.buffer.length;
    mediaStore.delete(key);
  }
}

module.exports = {
  getJsonCache,
  setJsonCache,
  invalidatePrefix,
  getMediaCache,
  setMediaCache,
  invalidateMedia,
};
