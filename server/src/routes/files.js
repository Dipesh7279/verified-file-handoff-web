const express = require('express');
const multer = require('multer');
const { createWriteStream } = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { isAllowedMimeType, isBlockedExtension } = require('../config/storage');
const { HttpError } = require('../utils/http-error');
const { sendDownload } = require('../utils/send-download');
const published = { uploadState: { $exists: false } };

function fileSummary(file) {
  return {
    id: file._id.toString(),
    name: file.name,
    size: file.size,
    createdAt: file.createdAt,
    deleting: Boolean(file.deleting),
    uploadOperationId: file.uploadOperationId,
  };
}

function ownedFile(req) {
  if (!/^[a-f\d]{24}$/i.test(req.params.id)) {
    throw new HttpError(404, 'File not found.');
  }
  return { ...published, _id: req.params.id, owner: req.user._id };
}

function createFileRouter(File, storage, maxFileSize, uploads, staging, before = []) {
  const router = express.Router();
  const stages = new WeakMap();
  const upload = multer({
    storage: {
      _handleFile(req, file, callback) {
        const stage = stages.get(req);
        const destination = path.join(storage.tempPath, stage.name);
        const output = createWriteStream(destination, { flags: 'wx', mode: 0o600 });
        output.once('open', () => { stage.ownsFile = true; });
        stage.write = pipeline(file.stream, output, { signal: stage.controller.signal });
        stage.write.then(() => callback(null, { path: destination, size: output.bytesWritten }), callback);
      },
      _removeFile(_req, _file, callback) {
        // The route owns removal so admission stays reserved until the writer closes.
        callback(null);
      },
    },
    defParamCharset: 'utf8',
    limits: { fileSize: maxFileSize, files: 1, fields: 0, parts: 2 },
    fileFilter(req, file, callback) {
      file.originalname = file.originalname.normalize('NFC');
      if (!file.originalname.trim() || Buffer.byteLength(file.originalname) > 255
        || /[\x00-\x1f\x7f]/.test(file.originalname)) {
        return callback(new HttpError(400, 'Use a filename between 1 and 255 bytes without control characters.'));
      }
      if (isBlockedExtension(file.originalname) || !isAllowedMimeType(file.mimetype)) {
        return callback(new HttpError(415, 'This file type is not supported.'));
      }
      callback(null, true);
    },
  }).single('file');

  function parseUpload(req, res) {
    return new Promise((resolve, reject) => upload(req, res, error => {
      if (error instanceof multer.MulterError) {
        if (error.code === 'LIMIT_FILE_SIZE') {
          return reject(new HttpError(413, 'The file exceeds the upload size limit.'));
        }
        return reject(new HttpError(400, 'Send exactly one file per upload request.'));
      }
      if (/^(Multipart:|Unexpected end of form)/.test(error?.message ?? '')) {
        return reject(new HttpError(400, 'The upload was incomplete or malformed.'));
      }
      if (error) reject(error);
      else resolve();
    }));
  }

  router.get('/', before, async (req, res) => {
    const files = await File.find({ ...published, owner: req.user._id }).sort({ createdAt: -1, _id: -1 }).lean();
    res.json({ files: files.map(fileSummary), maxFileSize });
  });

  router.post('/', before, async (req, res) => {
    if (!req.is('multipart/form-data')) throw new HttpError(415, 'Send one file using multipart form data.');
    const uploadOperationId = req.get('X-Upload-Operation-Id');
    if (uploadOperationId !== undefined && !/^[a-f0-9]{32}$/.test(uploadOperationId)) {
      throw new HttpError(400, 'Invalid upload operation ID.');
    }
    const name = staging.acquire();
    if (!name) {
      res.set('Retry-After', '5');
      throw new HttpError(503, 'Temporary upload storage is busy. Try again shortly.');
    }
    const stage = { name, controller: new AbortController() };
    stages.set(req, stage);
    const abort = () => stage.controller.abort();
    const close = () => { if (!req.complete) abort(); };
    req.on('aborted', abort);
    req.on('error', abort);
    req.on('close', close);
    let record;
    try {
      await parseUpload(req, res);
      if (res.destroyed) return;
      if (!req.file) throw new HttpError(400, 'Select a file to upload.');
      if (req.file.size > maxFileSize) throw new HttpError(413, 'The file exceeds the upload size limit.');
      record = await uploads.save(req.file, req.user._id, uploadOperationId);
    } catch (error) {
      if (!res.destroyed) throw error;
    } finally {
      req.off('aborted', abort);
      req.off('error', abort);
      req.off('close', close);
      await stage.write?.catch(() => {});
      await staging.release(name, stage.ownsFile);
      stages.delete(req);
    }
    if (!res.destroyed) res.status(201).json({ file: fileSummary(record) });
  });

  router.get('/:id/download', before, async (req, res, next) => {
    const file = await File.findOne({ ...ownedFile(req), deleting: false }).lean();
    if (!file) throw new HttpError(404, 'File not found.');
    sendDownload(res, next, storage.filePath(file.storageKey), file.name);
  });

  router.delete('/:id', before, async (req, res) => {
    const file = await File.findOneAndUpdate(ownedFile(req), { deleting: true }, { returnDocument: 'after' });
    if (!file) throw new HttpError(404, 'File not found.');
    try {
      await uploads.remove(file);
    } catch (error) {
      console.error('Could not finish file deletion.', error.name);
      throw new HttpError(503, 'Deletion is pending. Use Retry deletion to try again.');
    }
    res.sendStatus(204);
  });

  return router;
}

module.exports = { createFileRouter };
