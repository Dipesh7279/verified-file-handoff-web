const express = require('express');
const path = require('node:path');
const { rateLimit } = require('express-rate-limit');
const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { stat } = require('node:fs/promises');
const { HttpError } = require('../utils/http-error');
const { sendDownload } = require('../utils/send-download');

const fileIdPattern = /^[a-f0-9]{24}$/i;
const activeFile = { deleting: false, uploadState: { $exists: false } };
const expiryOptions = [1, 24, 168];
const demoLimit = 250;
const demoQueueLimit = 16;
const demoDuration = 30 * 60 * 1000;
const revisionLimit = 20;
const historyPageSize = 20;
const availabilityConcurrency = 8;
const maxHandoffBytes = 200 * 1024 * 1024;
const creationConcurrency = 2;
const sampleFiles = ['Inspection summary.txt', 'Photo checklist.txt', 'Reviewer notes.txt'].map((name, index) => ({
  _id: String(index + 1).padStart(24, '0'),
  name,
  filename: path.join(__dirname, '../demo-files', name),
}));
const sampleOriginal = sampleFiles[2];
const sampleReplacement = {
  _id: String(4).padStart(24, '0'),
  name: 'Corrected reviewer notes.txt',
  filename: path.join(__dirname, '../demo-files/Corrected reviewer notes.txt'),
};
const staleRevision = 'This handoff has changed. Refresh the handoff before trying again.';

function revisionOf(handoff) {
  return handoff.revision ?? 1;
}

function activeRevision(handoff) {
  return {
    _id: handoff._id,
    revokedAt: null,
    expiresAt: { $gt: new Date() },
    revision: handoff.revision ?? { $exists: false },
  };
}

function requireRevision(handoff, value) {
  // Older callers omitted the revision. They can act only on the initial package.
  if (revisionOf(handoff) !== (value === undefined ? 1 : value)) throw new HttpError(409, staleRevision);
}

function checkActive(handoff) {
  if (handoff.revokedAt) throw new HttpError(410, 'The sender revoked this handoff link.');
  if (handoff.expiresAt <= new Date()) {
    throw new HttpError(410, handoff.demo
      ? 'This sample handoff expired. Start a new sample at /demo.'
      : 'This handoff link expired. Ask the sender for a new link.');
  }
}

function handoffDetails(handoff) {
  const replacement = handoff.replacement;
  return {
    revision: revisionOf(handoff),
    canRequestReplacement: revisionOf(handoff) < revisionLimit
      && (!handoff.demo || handoff.manifest.some(file => String(file.fileId) === sampleOriginal._id)),
    replacement: replacement ? {
      id: String(replacement._id),
      fileId: String(replacement.fileId),
      name: handoff.manifest.find(file => String(file.fileId) === String(replacement.fileId))?.name,
      reason: replacement.reason,
    } : null,
    receipt: handoff.receipt,
    receiptHistory: (handoff.receiptHistory ?? []).map(previous => ({
      revision: previous.revision,
      receipt: previous.receipt,
      files: previous.manifest.map(({ name, size, checksum }) => ({ name, size, checksum })),
    })),
  };
}

function senderView(handoff, availableIds) {
  let status = handoff.receipt ? 'Confirmed' : 'Pending';
  if (handoff.revokedAt) status = 'Revoked';
  else if (handoff.expiresAt <= new Date()) status = 'Expired';
  return {
    id: String(handoff._id),
    status,
    expiresAt: handoff.expiresAt,
    fileCount: handoff.manifest.length,
    verifiedCount: handoff.verifiedFileIds.length,
    unavailableCount: availableIds
      ? handoff.manifest.filter(entry => !availableIds.has(String(entry.fileId))).length
      : 0,
    fileIds: handoff.manifest.map(file => String(file.fileId)),
    ...handoffDetails(handoff),
  };
}

async function applyReplacement(Handoff, handoff, request, file, filename, stillAvailable) {
  checkActive(handoff);
  requireRevision(handoff, request.revision);
  const pending = handoff.replacement;
  if (!pending || String(pending._id) !== request.requestId) throw new HttpError(409, staleRevision);
  if (handoff.manifest.some(entry => String(entry.fileId) === String(file._id))) {
    throw new HttpError(409, 'Choose a file that is not already in this handoff.');
  }
  const entry = await manifestEntry(file, filename, handoff.challenge);
  if (stillAvailable && !await stillAvailable()) throw new HttpError(409, 'The replacement file is unavailable.');
  const update = {
    $set: {
      manifest: handoff.manifest.map(item => String(item.fileId) === String(pending.fileId) ? entry : item),
      revision: revisionOf(handoff) + 1,
      receipt: null,
      replacement: null,
    },
    $pull: { verifiedFileIds: pending.fileId },
  };
  if (handoff.receipt) {
    update.$push = {
      receiptHistory: { revision: revisionOf(handoff), manifest: handoff.manifest, receipt: handoff.receipt },
    };
  }
  const result = await Handoff.updateOne({ ...activeRevision(handoff), 'replacement._id': pending._id }, update);
  if (!result.matchedCount) throw new HttpError(409, staleRevision);
}

async function manifestEntry(file, filename, challenge) {
  const checksum = createHash('sha256');
  const verificationHash = createHash('sha256').update(challenge);
  let size = 0;
  try {
    for await (const chunk of createReadStream(filename)) {
      size += chunk.length;
      if (file.size !== undefined && size > file.size) break;
      checksum.update(chunk);
      verificationHash.update(chunk);
    }
  } catch (error) {
    if (error.code === 'ENOENT') throw new HttpError(409, 'The stored copy of ' + file.name + ' is unavailable. Deselect it or upload a new copy.');
    throw error;
  }
  if (file.size !== undefined && size !== file.size) {
    throw new HttpError(409, 'A selected file changed in storage. Upload it again before sharing.');
  }
  return { fileId: file._id, name: file.name, size, checksum: checksum.digest('hex'), verificationHash: verificationHash.digest('hex') };
}

function creationToken(key, challenge) {
  return createHmac('sha256', Buffer.from(key, 'hex')).update(challenge).digest('base64url');
}

async function issueHandoff(Handoff, files, filenameFor, fields, creationKey) {
  // The private proof includes a fresh challenge and the bytes of each file.
  const challenge = randomBytes(16).toString('hex');
  const manifest = [];
  for (const file of files) manifest.push(await manifestEntry(file, filenameFor(file), challenge));
  const token = creationKey ? creationToken(creationKey, challenge) : randomBytes(32).toString('base64url');
  const handoff = await Handoff.create({
    ...fields,
    tokenHash: createHash('sha256').update(token).digest('hex'),
    challenge,
    manifest,
  });
  return { handoff, token };
}

function createDemoHandoffs({ Handoff }, before = []) {
  const router = express.Router();
  let previous = Promise.resolve();
  let pending = 0;
  const limit = rateLimit({
    windowMs: 60000,
    limit: 15,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { message: 'Too many demo sessions started. Try again in a minute.' },
  });
  router.post('/', before, limit, async (_req, res) => {
    if (pending >= demoQueueLimit) throw new HttpError(503, 'The demo is busy. Try again shortly.');
    pending++;
    // The disk-backed service uses one application instance. Serialize capacity checks and creation.
    const creation = previous.then(async () => {
      const count = await Handoff.countDocuments({ purgeAt: { $exists: true } });
      if (count >= demoLimit) throw new HttpError(503, 'The demo is at capacity. Try again shortly.');
      const expiresAt = new Date(Date.now() + demoDuration);
      return issueHandoff(Handoff, sampleFiles, file => file.filename, {
        demo: true, expiresAt, purgeAt: expiresAt,
      });
    });
    previous = creation.catch(() => {});
    try {
      const { token } = await creation;
      res.status(201).json({ token });
    } finally {
      pending--;
    }
  });
  return router;
}

function createSenderHandoffs({ File, Handoff }, storage, before = []) {
  const router = express.Router();
  let creating = 0;
  router.get('/', before, async (req, res) => {
    const filter = { owner: req.user._id };
    const { before } = req.query;
    if (before !== undefined) {
      const cursor = typeof before === 'string' && /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z),([a-f0-9]{24})$/.exec(before);
      const createdAt = cursor && new Date(cursor[1]);
      if (!createdAt || !Number.isFinite(+createdAt) || createdAt.toISOString() !== cursor[1]) {
        throw new HttpError(400, 'Invalid handoff history cursor.');
      }
      filter.$or = [{ createdAt: { $lt: createdAt } }, { createdAt, _id: { $lt: cursor[2] } }];
    }
    const matches = await Handoff.find(filter).sort({ createdAt: -1, _id: -1 }).limit(historyPageSize + 1).lean();
    const handoffs = matches.slice(0, historyPageSize);
    const ids = [...new Set(handoffs.flatMap(handoff => handoff.manifest.map(entry => String(entry.fileId))))];
    const available = ids.length ? await File.find({
      ...activeFile, owner: req.user._id, _id: { $in: ids },
    }).select('storageKey size').lean() : [];
    const availableIds = new Set();
    for (let offset = 0; offset < available.length; offset += availabilityConcurrency) {
      await Promise.all(available.slice(offset, offset + availabilityConcurrency).map(async file => {
        const stored = await stat(storage.filePath(file.storageKey)).catch(() => null);
        if (stored?.isFile() && stored.size === file.size) availableIds.add(String(file._id));
      }));
    }
    const last = handoffs.at(-1);
    const nextCursor = matches.length > historyPageSize
      ? last.createdAt.toISOString() + ',' + last._id : undefined;
    res.json({ handoffs: handoffs.map(handoff => senderView(handoff, availableIds)), nextCursor });
  });
  router.post('/', before, async (req, res) => {
    const { fileIds, expiresInHours, creationKey } = req.body ?? {};
    if (!Array.isArray(fileIds) || !fileIds.length
      || !fileIds.every(id => typeof id === 'string' && fileIdPattern.test(id))) {
      throw new HttpError(400, 'Select at least one file to share.');
    }
    if (!expiryOptions.includes(expiresInHours)) throw new HttpError(400, 'Choose a valid expiration.');

    const ids = [...new Set(fileIds.map(id => id.toLowerCase()))];
    const fields = { owner: req.user._id, expiresAt: new Date(Date.now() + expiresInHours * 3600000) };
    async function replayCreation() {
      const existing = await Handoff.findOne({ owner: fields.owner, creationHash: fields.creationHash }).lean();
      if (!existing) return false;
      checkActive(existing);
      res.json({ handoff: senderView(existing), token: creationToken(creationKey, existing.challenge) });
      return true;
    }
    if (creationKey !== undefined) {
      if (typeof creationKey !== 'string' || !/^[0-9a-f]{64}$/.test(creationKey)) {
        throw new HttpError(400, 'Invalid handoff creation key.');
      }
      fields.creationHash = createHash('sha256')
        .update(JSON.stringify([fields.owner, ids, expiresInHours, creationKey])).digest('hex');
      if (await replayCreation()) return;
    }
    const files = await File.find({ ...activeFile, owner: req.user._id, _id: { $in: ids } }).lean();
    if (files.length !== ids.length) throw new HttpError(404, 'One or more selected files are unavailable.');
    const total = files.reduce((sum, file) => sum + file.size, 0);
    if (total > maxHandoffBytes) throw new HttpError(413, 'A handoff can contain up to 200 MiB total. Select fewer or smaller files.');
    if (creating >= creationConcurrency) {
      res.set('Retry-After', '3');
      throw new HttpError(503, 'Handoff creation is busy. Try again shortly.');
    }
    const byId = new Map(files.map(file => [String(file._id), file]));
    creating++;
    try {
      const { handoff, token } = await issueHandoff(Handoff, ids.map(id => byId.get(id)),
        file => storage.filePath(file.storageKey), fields, creationKey);
      res.status(201).json({ handoff: senderView(handoff), token });
    } catch (error) {
      if (creationKey && error.code === 11000 && await replayCreation()) return;
      throw error;
    } finally {
      creating--;
    }
  });
  router.post('/:id/replacement', before, async (req, res) => {
    if (!fileIdPattern.test(req.params.id)) throw new HttpError(404, 'Handoff not found.');
    const handoff = await Handoff.findOne({ _id: req.params.id, owner: req.user._id }).lean();
    if (!handoff) throw new HttpError(404, 'Handoff not found.');
    const request = req.body ?? {};
    if (typeof request.fileId !== 'string' || !fileIdPattern.test(request.fileId)) {
      throw new HttpError(400, 'Choose a replacement file.');
    }
    checkActive(handoff);
    requireRevision(handoff, request.revision);
    const filter = { ...activeFile, owner: req.user._id, _id: request.fileId };
    const file = await File.findOne(filter).lean();
    if (!file) throw new HttpError(404, 'The replacement file is unavailable.');
    await applyReplacement(Handoff, handoff, request, file, storage.filePath(file.storageKey), () => File.exists(filter));
    res.sendStatus(204);
  });
  router.delete('/:id', before, async (req, res) => {
    if (!fileIdPattern.test(req.params.id)) throw new HttpError(404, 'Handoff not found.');
    const handoff = await Handoff.findOneAndUpdate(
      { _id: req.params.id, owner: req.user._id, revokedAt: null },
      { $set: { revokedAt: new Date() } },
    ).lean();
    if (!handoff && !await Handoff.exists({ _id: req.params.id, owner: req.user._id })) {
      throw new HttpError(404, 'Handoff not found.');
    }
    res.sendStatus(204);
  });
  return router;
}

function createRecipientHandoffs({ File, Handoff }, storage, before = []) {
  const router = express.Router();
  async function findHandoff(req) {
    const token = req.get('X-Handoff-Token');
    if (!/^[A-Za-z0-9_-]{43}$/.test(token ?? '')) throw new HttpError(404, 'This handoff link is invalid.');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const handoff = await Handoff.findOne({ tokenHash }).lean();
    if (!handoff) throw new HttpError(404, 'This handoff link is invalid.');
    checkActive(handoff);
    return handoff;
  }
  function findEntry(req, handoff) {
    const entry = handoff.manifest.find(file => String(file.fileId) === req.params.id);
    if (!entry) throw new HttpError(404, 'This file is outside the handoff.');
    return entry;
  }

  router.get('/', before, async (req, res) => {
    const handoff = await findHandoff(req);
    const verified = new Set(handoff.verifiedFileIds.map(String));
    res.json({
      expiresAt: handoff.expiresAt,
      challenge: handoff.challenge,
      ...handoffDetails(handoff),
      demo: Boolean(handoff.demo),
      sampleReplacement: handoff.demo ? { fileId: sampleOriginal._id, name: sampleReplacement.name } : undefined,
      files: handoff.manifest.map(entry => ({
        id: String(entry.fileId),
        name: entry.name,
        size: entry.size,
        checksum: entry.checksum,
        verified: verified.has(String(entry.fileId)),
      })),
    });
  });

  router.post('/files/:id/replacement', before, async (req, res) => {
    const handoff = await findHandoff(req);
    requireRevision(handoff, req.body?.revision);
    const entry = findEntry(req, handoff);
    if (handoff.demo && String(entry.fileId) !== sampleOriginal._id) {
      throw new HttpError(400, 'The sample replacement is available for Reviewer notes.txt.');
    }
    if (revisionOf(handoff) >= revisionLimit) throw new HttpError(409, 'Ask the sender to create a new link for more changes.');
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (!reason || reason.length > 200) throw new HttpError(400, 'Enter a reason of 1 to 200 characters.');
    const result = await Handoff.updateOne({ ...activeRevision(handoff), replacement: null }, {
      $set: { replacement: { fileId: entry.fileId, reason } },
    });
    if (!result.matchedCount) {
      const current = await findHandoff(req);
      requireRevision(current, req.body?.revision);
      throw new HttpError(409, 'A replacement request is already open. Refresh the handoff.');
    }
    res.sendStatus(204);
  });

  router.delete('/replacement', before, async (req, res) => {
    const handoff = await findHandoff(req);
    requireRevision(handoff, req.body?.revision);
    if (!handoff.replacement || String(handoff.replacement._id) !== req.body?.requestId) {
      throw new HttpError(409, staleRevision);
    }
    const result = await Handoff.updateOne({ ...activeRevision(handoff), 'replacement._id': handoff.replacement._id }, {
      $set: { replacement: null },
    });
    if (!result.matchedCount) {
      await findHandoff(req);
      throw new HttpError(409, staleRevision);
    }
    res.sendStatus(204);
  });

  router.post('/demo/replacement', before, async (req, res) => {
    const handoff = await findHandoff(req);
    if (!handoff.demo) throw new HttpError(404, 'Sample handoff not found.');
    await applyReplacement(Handoff, handoff, req.body ?? {}, sampleReplacement, sampleReplacement.filename);
    res.sendStatus(204);
  });

  router.get('/files/:id/download', before, async (req, res, next) => {
    const handoff = await findHandoff(req);
    const entry = findEntry(req, handoff);
    if (handoff.demo) {
      const file = [...sampleFiles, sampleReplacement].find(candidate => candidate._id === String(entry.fileId));
      if (!file) throw new HttpError(404, 'The sample file is unavailable.');
      return sendDownload(res, next, file.filename, entry.name);
    }
    const file = await File.findOne({ ...activeFile, _id: entry.fileId, owner: handoff.owner }).lean();
    if (!file) throw new HttpError(404, 'The shared file is unavailable. Contact the sender.');
    sendDownload(res, next, storage.filePath(file.storageKey), entry.name);
  });

  router.post('/files/:id/verify', before, async (req, res) => {
    const handoff = await findHandoff(req);
    requireRevision(handoff, req.body?.revision);
    const entry = findEntry(req, handoff);
    const proof = req.body?.proof;
    if (typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof)
      || !timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(entry.verificationHash, 'hex'))) {
      throw new HttpError(422, 'This file did not match the handoff. Try downloading it again.');
    }
    const result = await Handoff.updateOne(activeRevision(handoff), { $addToSet: { verifiedFileIds: entry.fileId } });
    if (!result.matchedCount) {
      await findHandoff(req);
      throw new HttpError(409, staleRevision);
    }
    res.sendStatus(204);
  });

  router.post('/confirm', before, async (req, res) => {
    const handoff = await findHandoff(req);
    requireRevision(handoff, req.body?.revision);
    if (handoff.receipt) return res.json({ receipt: handoff.receipt });
    if (handoff.replacement) throw new HttpError(409, 'Resolve the replacement request before confirming receipt.');
    const input = req.body?.recipientName;
    const recipientName = typeof input === 'string' ? input.trim() : '';
    if (!recipientName || recipientName.length > 100) throw new HttpError(400, 'Enter a name of 1 to 100 characters.');
    const updated = await Handoff.findOneAndUpdate({
      ...activeRevision(handoff),
      receipt: null,
      replacement: null,
      verifiedFileIds: { $all: handoff.manifest.map(entry => entry.fileId) },
    }, {
      $set: { receipt: { recipientName, confirmedAt: new Date() } },
    }, { returnDocument: 'after' }).lean();

    if (updated) return res.json({ receipt: updated.receipt });
    const current = await findHandoff(req);
    requireRevision(current, req.body?.revision);
    const receipt = current.receipt;
    if (!receipt && current.replacement) throw new HttpError(409, 'Resolve the replacement request before confirming receipt.');
    if (!receipt) throw new HttpError(409, 'Verify every file before confirming receipt.');
    res.json({ receipt });
  });
  return router;
}

module.exports = { createDemoHandoffs, createSenderHandoffs, createRecipientHandoffs };
