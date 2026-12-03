const express = require('express');
const helmet = require('helmet');
const morgan = require('morgan');
const { STATUS_CODES } = require('node:http');
const { version } = require('../package.json');
const { createAuth } = require('./routes/auth');
const { createFileRouter } = require('./routes/files');
const { createDemoHandoffs, createSenderHandoffs, createRecipientHandoffs } = require('./routes/handoffs');
const { HttpError } = require('./utils/http-error');

function createApp({ config, connection, models, storage, uploads, staging }) {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxyHops) app.set('trust proxy', config.trustProxyHops);
  app.use(helmet(config.production ? {} : {
    contentSecurityPolicy: { directives: { upgradeInsecureRequests: null } },
  }));
  if (config.environment !== 'test') {
    app.use(morgan((tokens, req, res) => [
      tokens.method(req, res), req.path, tokens.status(req, res) ?? '-',
      (tokens['response-time'](req, res) ?? '-') + ' ms',
    ].join(' '), { skip: req => ['/health', '/ready'].includes(req.path) }));
  }

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      environment: config.environment,
      version,
    });
  });
  app.get('/ready', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (connection.readyState !== 1) return res.status(503).json({ status: 'unavailable' });
      await connection.db.command({ ping: 1 }, { timeoutMS: 1500 });
      res.json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  function requireDashboardHeader(req, _res, next) {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)
      && req.get('X-Requested-With') !== 'FileServer') {
      return next(new HttpError(403, 'Send this request from the file dashboard.'));
    }
    next();
  }

  app.get('/api', (_req, res) => {
    res.json({
      name: 'File Server API',
      registrationOpen: config.allowRegistration,
      version,
      endpoints: [
        'GET /health',
        'GET /ready',
        'GET /api',
        'POST /api/auth/register',
        'POST /api/auth/login',
        'GET /api/auth/me',
        'POST /api/auth/logout',
        'GET /api/files',
        'POST /api/files',
        'GET /api/files/:id/download',
        'DELETE /api/files/:id',
        'GET /api/handoffs',
        'POST /api/handoffs',
        'POST /api/handoffs/:id/replacement',
        'DELETE /api/handoffs/:id',
        'POST /api/demo',
        'GET /api/receive',
        'GET /api/receive/files/:id/download',
        'POST /api/receive/files/:id/verify',
        'POST /api/receive/files/:id/replacement',
        'DELETE /api/receive/replacement',
        'POST /api/receive/demo/replacement',
        'POST /api/receive/confirm',
      ],
    });
  });

  function requireDatabase(_req, _res, next) {
    if (connection.readyState !== 1) {
      return next(new HttpError(503, 'The database is temporarily unavailable. Try again shortly.'));
    }
    next();
  }

  const databaseRoute = [requireDashboardHeader, requireDatabase];
  const json = express.json({ limit: '16kb' });
  const auth = createAuth(models, config, [...databaseRoute, json]);
  const privateRoute = [...databaseRoute, auth.requireUser];
  app.use('/api/auth', auth.router);
  app.use('/api/files', createFileRouter(models.File, storage, config.maxFileSize, uploads, staging, privateRoute));
  app.use('/api/handoffs', createSenderHandoffs(models, storage, [...privateRoute, json]));
  app.use('/api/demo', createDemoHandoffs(models, databaseRoute));
  app.use('/api/receive', createRecipientHandoffs(models, storage, [...databaseRoute, json]));
  app.get('/demo', (_req, res) => res.sendFile('demo.html', { root: config.publicPath }));
  app.use(express.static(config.publicPath));

  app.use((_req, _res, next) => next(new HttpError(404, 'This page or endpoint was not found.')));
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);

    const requestedStatus = error.status ?? error.statusCode;
    const status = Number.isInteger(requestedStatus) && requestedStatus >= 400 && requestedStatus < 600
      ? requestedStatus
      : 500;
    if (status === 500) {
      console.error('An unexpected server error occurred.', error.name);
    }

    const message = error instanceof HttpError
      ? error.message
      : (status === 400 ? 'The request could not be read.' : STATUS_CODES[status]);
    res.status(status).json({
      success: false,
      error: STATUS_CODES[status],
      message,
    });
  });

  return app;
}

module.exports = { createApp };
