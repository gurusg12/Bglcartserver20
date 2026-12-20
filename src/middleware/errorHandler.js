export function notFoundHandler(req, res) {
  res.status(404).json({
    success: false,
    message: `API endpoint not found: ${req.method} ${req.originalUrl}`,
  });
}

export function errorHandler(err, _req, res, _next) {
  if (err?.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({
      success: false,
      message: 'Uploaded file exceeds the 5MB size limit.',
    });
  }

  if (err?.code === 'SQLITE_CONSTRAINT_UNIQUE') {
    return res.status(409).json({
      success: false,
      message: 'A record with that unique value already exists.',
    });
  }

  if (err?.code === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
    return res.status(400).json({
      success: false,
      message: 'Referenced record does not exist or cannot be removed while in use.',
    });
  }

  const status = err?.statusCode || err?.status || 500;
  const message =
    status < 500 && err?.message
      ? err.message
      : 'An unexpected server error occurred.';

  const payload = { success: false, message };
  if (err?.details && status < 500) {
    payload.details = err.details;
  }

  if (status >= 500) {
    console.error('[BGLCart Error]', err);
  }

  return res.status(status).json(payload);
}
