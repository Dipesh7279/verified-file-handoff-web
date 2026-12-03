const dotenv = require('dotenv');
const path = require('node:path');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { readConfig } = require('./src/config/environment');
const { connectDatabase } = require('./src/config/database');
const { initializeStorage } = require('./src/config/storage');
const { initializeModels } = require('./src/models');
const { createUploads } = require('./src/services/uploads');
const { createStaging } = require('./src/services/staging');
const { createApp } = require('./src/app');

const httpDrainMs = 5000;
const recoveryMs = 2000;
const databaseCloseMs = 2000;

async function within(task, milliseconds, message) {
  let timer;
  try {
    return await Promise.race([task, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function startServer(config = readConfig()) {
  const storage = await initializeStorage(config);
  const connection = await connectDatabase(config.mongoUri);

  try {
    const models = await initializeModels(connection).catch(error => {
      const message = 'Could not initialize the MongoDB collections.';
      if (error?.code === 11000) {
        throw new Error(message + ' Duplicate records prevented creation of a unique index. Inspect and resolve the duplicate records before restarting.');
      }
      if (error?.code === 13) {
        throw new Error(message + ' Check that the database user has permission to create collections and indexes.');
      }
      throw new Error(message + ' Check the database configuration and indexes.');
    });
    const uploads = createUploads(models.File, storage, config.maxAccountStorageBytes);
    const staging = createStaging(storage, config.maxStagedUploadBytes, config.maxFileSize);
    await staging.initialize();
    const app = createApp({ config, connection, models, storage, uploads, staging });
    let recovery;
    function recover() {
      recovery ??= Promise.all([
        staging.recover(),
        connection.readyState === 1
          ? uploads.recover().catch(error => console.error('Could not reconcile file storage.', error.name))
          : undefined,
      ]).finally(() => { recovery = undefined; });
      return recovery;
    }

    let ready = false;
    const server = createServer((req, res) => {
      if (ready) return app(req, res);
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('File Server is starting.');
    });
    server.listen(config.port, config.host);
    await once(server, 'listening');
    await recover();
    ready = true;
    const recoveryTimer = setInterval(recover, 5000).unref();
    connection.on('reconnected', recover);
    let shutdown;

    return {
      server,
      close() {
        shutdown ??= (async () => {
          clearInterval(recoveryTimer);
          connection.off('reconnected', recover);
          const drained = new Promise((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
          });
          const cleanupErrors = [];
          await within(drained, httpDrainMs, 'HTTP drain deadline exceeded.').catch(error => {
            console.error(error.message);
            server.closeAllConnections();
          });
          await within(recover(), recoveryMs, 'Storage recovery deadline exceeded.')
            .catch(error => cleanupErrors.push(error));
          await within(connection.close(), databaseCloseMs, 'MongoDB close deadline exceeded.')
            .catch(error => cleanupErrors.push(error));
          if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'Shutdown cleanup did not finish.');
        })();
        return shutdown;
      },
    };
  } catch (error) {
    await connection.close();
    throw error;
  }
}

async function main() {
  dotenv.config({ path: path.join(__dirname, '.env'), quiet: true });
  const config = readConfig();
  const running = await startServer(config);
  console.log('File Server is listening on port ' + running.server.address().port + '.');

  const shutdown = () => {
    setTimeout(() => {
      console.error('Shutdown deadline exceeded.');
      process.exit(1);
    }, httpDrainMs + recoveryMs + databaseCloseMs + 1000).unref();
    running.close().catch(() => {
      console.error('The server could not shut down cleanly.');
      process.exit(1);
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (require.main === module) {
  main().catch(error => {
    console.error('File Server could not start. ' + error.message);
    process.exitCode = 1;
  });
}

module.exports = { startServer };
