const { randomUUID } = require('node:crypto');
const { HttpError } = require('../utils/http-error');

const recoveryBatchSize = 32;

function createUploads(File, storage, maxAccountStorageBytes) {
  const activeUploads = new Set();
  const reservations = new Map();
  const deletions = new Map();
  let lastUpload;
  let lastDeletion;
  let recovery;

  async function reserve(file) {
    if (!maxAccountStorageBytes) {
      await file.save();
      return;
    }

    const owner = file.owner.toString();
    const previous = reservations.get(owner);
    let release;
    const turn = new Promise(resolve => { release = resolve; });
    reservations.set(owner, turn);
    try {
      await previous;
      // Include pending uploads and deletions until their bytes have been removed.
      const [usage] = await File.aggregate([
        { $match: { owner: file.owner } },
        { $group: { _id: null, bytes: { $sum: '$size' } } },
      ]);
      if (file.size > maxAccountStorageBytes - (usage?.bytes ?? 0)) {
        throw new HttpError(413, 'Your account storage quota would be exceeded. Delete files and try again.');
      }
      await file.save();
    } finally {
      release();
      if (reservations.get(owner) === turn) reservations.delete(owner);
    }
  }

  async function finishCopy(file) {
    await storage.finishSave(file.storageKey, file._id);
    await File.updateOne({ _id: file._id }, { $unset: { uploadCopy: 1 } });
  }

  async function discardCopy(file) {
    if (file.uploadCopy) await storage.discardSave(file.storageKey, file._id);
    // Older pending records carry no proof that they created the destination.
    await File.deleteOne({ _id: file._id, uploadState: { $in: ['pending', 'discarding'] } });
  }

  async function save(staged, owner, uploadOperationId) {
    const file = new File({
      owner,
      storageKey: randomUUID(),
      name: staged.originalname,
      size: staged.size,
      uploadState: 'pending',
      uploadCopy: true,
      uploadOperationId,
    });
    activeUploads.add(file.storageKey);

    try {
      await reserve(file);
      try {
        await storage.save(staged.path, file.storageKey, file._id);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        await discardCopy(file);
        throw new HttpError(409, 'The upload could not be stored. Try the upload again.');
      }
      const published = await File.findOneAndUpdate(
        { _id: file._id, uploadState: 'pending' },
        { $unset: { uploadState: 1 } },
        { returnDocument: 'after' },
      ).lean();
      if (!published) throw new Error('The pending upload is unavailable.');
      await finishCopy(published).catch(error => console.error('Could not finish upload cleanup.', error.name));
      return published;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error.code === 11000 && error.keyPattern?.uploadOperationId) {
        throw new HttpError(409, 'This upload operation already exists. Check Stored files for its result.');
      }
      // Retain the bytes until MongoDB can distinguish a pending upload from a committed one.
      console.error('Could not confirm an upload.', error.name);
      throw new HttpError(503, 'The upload could not be confirmed. Refresh your files before retrying.');
    } finally {
      activeUploads.delete(file.storageKey);
    }
  }

  function remove(file) {
    const key = file.storageKey;
    if (!deletions.has(key)) {
      const deletion = (async () => {
        if (file.uploadCopy) await storage.finishSave(key, file._id);
        await storage.remove(key);
        await File.deleteOne({ _id: file._id, owner: file.owner, deleting: true });
      })().finally(() => deletions.delete(key));
      deletions.set(key, deletion);
    }
    return deletions.get(key);
  }

  function batch(filter, after) {
    return File.find({ ...filter, ...(after ? { _id: { $gt: after } } : {}) })
      .sort({ _id: 1 }).limit(recoveryBatchSize).lean();
  }

  async function recoverUploads() {
    const unfinished = { $in: ['pending', 'discarding'] };
    const candidates = await batch({ $or: [{ uploadState: unfinished }, { uploadCopy: true }] }, lastUpload);
    lastUpload = candidates.length === recoveryBatchSize ? candidates.at(-1)._id : undefined;
    for (const candidate of candidates) {
      if (activeUploads.has(candidate.storageKey)) continue;
      try {
        if (!candidate.uploadState) {
          await finishCopy(candidate);
          continue;
        }
        // Claim the pending record before touching disk; a successful commit wins.
        const abandoned = await File.findOneAndUpdate(
          { _id: candidate._id, uploadState: unfinished },
          { $set: { uploadState: 'discarding' } },
          { returnDocument: 'after' },
        ).lean();
        if (abandoned) await discardCopy(abandoned);
      } catch (error) {
        console.error('Could not discard an interrupted upload.', error.name);
      }
    }
  }

  async function recover() {
    await recoverUploads();
    const candidates = await batch({ deleting: true, uploadState: { $exists: false } }, lastDeletion);
    lastDeletion = candidates.length === recoveryBatchSize ? candidates.at(-1)._id : undefined;
    for (const candidate of candidates) {
      await remove(candidate).catch(error => console.error('Could not retry an interrupted deletion.', error.name));
    }
  }

  return {
    save,
    remove,
    recover() {
      recovery ??= recover().finally(() => { recovery = undefined; });
      return recovery;
    },
  };
}

module.exports = { createUploads };
