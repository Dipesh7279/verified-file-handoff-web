const path = require('node:path');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { randomUUID } = require('node:crypto');

const stagedUploadName = /^file-server-upload-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.stage$/;

const uploadPolicy = {
  // Allowed MIME types
  allowedMimeTypes: [
    // Documents
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'text/plain',
    'text/csv',
    'application/json',
    
    // Images
    'image/jpeg',
    'image/png',
    'image/gif',
    'image/webp',
    'image/svg+xml',
    'image/bmp',
    'image/tiff',
    
    // Archives
    'application/zip',
    'application/x-zip-compressed',
    'application/x-rar-compressed',
    'application/x-7z-compressed',
    'application/x-tar',
    'application/gzip',
    
    // Audio
    'audio/mpeg',
    'audio/wav',
    'audio/ogg',
    'audio/webm',
    'audio/aac',
    
    // Video
    'video/mp4',
    'video/webm',
    'video/avi',
    'video/quicktime',
    'video/x-msvideo'
  ],
  
  // Blocked file extensions (security - executable files)
  blockedExtensions: [
    '.exe', '.bat', '.cmd', '.sh', '.ps1',
    '.dll', '.msi', '.scr', '.com', '.vbs',
    '.js', '.jse', '.wsf', '.wsh', '.jar'
  ]
};

function isWithin(root, directory) {
  const relative = path.relative(root, directory);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function writableDirectory(directory, name) {
  try {
    await fs.mkdir(directory, { recursive: true });
    if (!(await fs.stat(directory)).isDirectory()) {
      throw new Error('Expected a directory.');
    }
    await fs.access(directory, constants.W_OK);
    return await fs.realpath(directory);
  } catch {
    throw new Error(`${name} must point to a writable directory.`);
  }
}

async function initializeStorage(config) {
  const publicPath = await fs.realpath(config.publicPath);
  for (const directory of [config.storagePath, config.tempPath]) {
    if (isWithin(publicPath, directory) || isWithin(directory, publicPath)) {
      throw new Error('File storage and temporary storage must be separate from the public web directory.');
    }
  }

  const storagePath = await writableDirectory(config.storagePath, 'STORAGE_PATH');
  const tempPath = await writableDirectory(config.tempPath, 'TEMP_PATH');
  if ([storagePath, tempPath].some(directory => isWithin(publicPath, directory) || isWithin(directory, publicPath))) {
    throw new Error('File storage and temporary storage must be separate from the public web directory.');
  }
  if (isWithin(storagePath, tempPath) || isWithin(tempPath, storagePath)) {
    throw new Error('STORAGE_PATH and TEMP_PATH must point to separate directories.');
  }

  function filePath(key) {
    if (!/^[a-f0-9-]{36}$/.test(key)) {
      throw new Error('Invalid storage key.');
    }
    return path.join(storagePath, key);
  }

  function copyPath(key, uploadId) {
    if (!/^[a-f0-9]{24}$/.test(String(uploadId))) throw new Error('Invalid upload ID.');
    return filePath(key) + '.' + uploadId + '.upload';
  }

  async function storedEntry(filename) {
    try {
      return await fs.lstat(filename, { bigint: true });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  }

  return {
    tempPath,
    filePath,
    newStagedUploadName() {
      return `file-server-upload-${randomUUID()}.stage`;
    },
    async listStagedUploads() {
      const entries = await fs.readdir(tempPath, { withFileTypes: true });
      return entries.filter(entry => entry.isFile() && stagedUploadName.test(entry.name)).map(entry => entry.name);
    },
    async removeStage(name) {
      if (!stagedUploadName.test(name)) throw new Error('Invalid staged upload name.');
      await fs.rm(path.join(tempPath, name), { force: true });
    },
    async save(stagedPath, key, uploadId) {
      // Copy across volumes into the destination directory. The hard link installs
      // the final name without overwriting and keeps proof of ownership for recovery.
      const copy = copyPath(key, uploadId);
      await fs.copyFile(stagedPath, copy, constants.COPYFILE_EXCL);
      await fs.link(copy, filePath(key));
    },
    async finishSave(key, uploadId) {
      await fs.rm(copyPath(key, uploadId), { force: true });
    },
    async discardSave(key, uploadId) {
      const copy = copyPath(key, uploadId);
      const original = await storedEntry(copy);
      if (!original) return;
      const installed = await storedEntry(filePath(key));
      if (original?.isFile() && installed?.isFile() && original.dev === installed.dev && original.ino === installed.ino) {
        await fs.rm(filePath(key), { force: true });
      }
      await fs.rm(copy, { force: true });
    },
    async remove(key) {
      await fs.rm(filePath(key), { force: true });
    },
  };
}

function isAllowedMimeType(mimeType) {
  return uploadPolicy.allowedMimeTypes.includes(mimeType);
}

function isBlockedExtension(filename) {
  return uploadPolicy.blockedExtensions.includes(path.extname(filename).toLowerCase());
}

module.exports = { initializeStorage, isAllowedMimeType, isBlockedExtension };
