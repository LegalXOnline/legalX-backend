/**
 * One uploaded file, held in memory, refused in words a person can act on.
 *
 * Multer reports a refused file by calling next(err), which skips the route and
 * its catch block altogether: every "too large" reached people as a 500.
 */

import multer from 'multer'
import type { Request, Response, NextFunction, RequestHandler } from 'express'

export function singleFile(o: { maxMb: number; types: string[]; typeError: string }): RequestHandler {
  const refusedType = new Error(o.typeError)
  const parse = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: o.maxMb * 1024 * 1024 },
    fileFilter: (_req, file, cb) => (o.types.includes(file.mimetype) ? cb(null, true) : cb(refusedType)),
  }).single('file')

  return (req: Request, res: Response, next: NextFunction) => {
    parse(req, res, (err: unknown) => {
      if (!err) { next(); return }
      if (err === refusedType) { res.status(400).json({ error: o.typeError, code: 'FILE_TYPE' }); return }
      if ((err as { code?: string }).code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: `File too large. Maximum ${o.maxMb} MB.`, code: 'FILE_TOO_LARGE' }); return
      }
      res.status(400).json({ error: 'That upload could not be read. Please try again.', code: 'UPLOAD_FAILED' })
    })
  }
}
