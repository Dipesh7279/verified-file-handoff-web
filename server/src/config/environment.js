const path = require('node:path');

const serverRoot = path.resolve(__dirname, '../..');
const supportedEnvironments = ['development', 'test', 'production'];

function integer(env, name, fallback, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  const value = env[name] ?? String(fallback);
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return number;
}

function directory(env, name, fallback, production) {
  const value = env[name];
  if (production && (!value?.trim() || !path.isAbsolute(value)
    || (process.platform === 'win32' && !/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(value)))) {
    throw new Error(`${name} must be an explicit absolute path in production.`);
  }
  return path.resolve(serverRoot, value || fallback);
}

function readConfig(env = process.env) {
  const environment = env.NODE_ENV ?? 'development';
  if (!supportedEnvironments.includes(environment)) {
    throw new Error('NODE_ENV must be development, test, or production.');
  }
  if (!env.MONGODB_URI?.trim()) {
    throw new Error('Set MONGODB_URI to the connection string for your MongoDB instance.');
  }

  const production = environment === 'production';
  const allowRegistration = env.ALLOW_REGISTRATION ?? 'true';
  if (!['true', 'false'].includes(allowRegistration)) {
    throw new Error('ALLOW_REGISTRATION must be true or false.');
  }
  const maxFileSize = integer(env, 'MAX_FILE_SIZE', 100 * 1024 * 1024, 1, Number.MAX_SAFE_INTEGER - 1);
  const maxStagedUploadBytes = integer(env, 'MAX_STAGED_UPLOAD_BYTES',
    Math.max(512 * 1024 * 1024, maxFileSize + 1), maxFileSize + 1);

  return {
    environment,
    production,
    allowRegistration: allowRegistration === 'true',
    mongoUri: env.MONGODB_URI,
    host: env.HOST || (production ? '0.0.0.0' : '127.0.0.1'),
    port: integer(env, 'PORT', 3000, 0, 65535),
    trustProxyHops: integer(env, 'TRUST_PROXY_HOPS', 0, 0),
    maxFileSize,
    maxStagedUploadBytes,
    maxAccountStorageBytes: integer(env, 'MAX_ACCOUNT_STORAGE_BYTES', production ? 500 * 1024 * 1024 : 0, 0),
    storagePath: directory(env, 'STORAGE_PATH', 'storage/files', production),
    tempPath: directory(env, 'TEMP_PATH', 'storage/temp', production),
    publicPath: path.join(serverRoot, 'public'),
  };
}

module.exports = { readConfig };
