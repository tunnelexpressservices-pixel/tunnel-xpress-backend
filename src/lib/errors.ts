import { Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { isMissingSchema, repairSchema } from './schemaGuard';

export class AppError extends Error {
  public statusCode: number;
  public isOperational: boolean;

  constructor(message: string, statusCode: number) {
    super(message);
    this.statusCode = statusCode;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }
}

export function errorHandler(err: Error, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      message: err.message,
    });
  }

  // A refused upload is the sender's to fix, so say what was wrong with it.
  if (err instanceof multer.MulterError) {
    const tooLarge = err.code === 'LIMIT_FILE_SIZE';
    return res.status(tooLarge ? 413 : 400).json({
      success: false,
      message: tooLarge ? 'That photo is too large to send. Please take it again.' : 'That file could not be uploaded. Please try again.',
    });
  }

  // Part of the database has gone missing (see lib/schemaGuard). It is put back in the background;
  // the same request works a few seconds later.
  if (isMissingSchema(err)) {
    console.error('Database is missing a column or table:', err.message.split('\n').pop());
    void repairSchema();
    res.setHeader('Retry-After', '20');
    return res.status(503).json({
      success: false,
      message: 'We are fixing a problem on our side. Please try again in a minute.',
    });
  }

  console.error('Unhandled error:', err);
  return res.status(500).json({
    success: false,
    message: 'Internal server error',
  });
}

export function notFound(_req: Request, res: Response) {
  res.status(404).json({
    success: false,
    message: 'Route not found',
  });
}
