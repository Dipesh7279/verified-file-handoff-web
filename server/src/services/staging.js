const cleanupBatchSize = 32;

function createStaging(storage, maxStagedUploadBytes, maxFileSize) {
  // Reserve the maximum streamed payload, including the parser's overflow byte.
  const capacity = Math.min(32, Math.floor(maxStagedUploadBytes / (maxFileSize + 1)));
  const active = new Set();
  const abandoned = new Set();
  let cleanup;

  async function clean() {
    for (const name of [...abandoned].slice(0, cleanupBatchSize)) {
      try {
        await storage.removeStage(name);
        abandoned.delete(name);
      } catch (error) {
        // Move failed entries to the back so they cannot starve newer work.
        abandoned.delete(name);
        abandoned.add(name);
        console.error('Could not remove a staged upload.', error.name);
      }
    }
  }

  function recover() {
    cleanup ??= clean().finally(() => { cleanup = undefined; });
    return cleanup;
  }

  return {
    async initialize() {
      for (const name of await storage.listStagedUploads()) abandoned.add(name);
      await recover();
    },
    acquire() {
      if (active.size + abandoned.size >= capacity) return null;
      const name = storage.newStagedUploadName();
      active.add(name);
      return name;
    },
    async release(name, ownsFile) {
      try {
        if (ownsFile) await storage.removeStage(name);
      } catch (error) {
        abandoned.add(name);
        console.error('Could not remove a staged upload.', error.name);
      } finally {
        active.delete(name);
      }
    },
    recover,
  };
}

module.exports = { createStaging };
