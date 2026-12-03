const { HttpError } = require('./http-error');

function sendDownload(res, next, filename, name) {
  res.type('application/octet-stream');
  res.download(filename, name, error => {
    if (!error) return;
    if (res.headersSent) return next(error);

    for (const header of ['Content-Disposition', 'Content-Type', 'Content-Length', 'Accept-Ranges', 'Last-Modified', 'ETag']) {
      res.removeHeader(header);
    }
    if ((error.status ?? error.statusCode) !== 416) res.removeHeader('Content-Range');
    if (error.code === 'ENOENT') {
      return next(new HttpError(404, 'The stored file is unavailable.'));
    }
    next(error);
  });
}

module.exports = { sendDownload };
