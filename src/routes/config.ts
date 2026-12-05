import { Router, Request, Response, NextFunction } from 'express'
import { clientConfig } from '../lib/settings'

/**
 * Public, client-safe business numbers, so the website and both apps read them
 * from the server and never hardcode them. Read-only; all values are harmless
 * to expose (free-call minutes, the ₹99 floor, the platform fee rate, etc.).
 */
const router = Router()

router.get('/', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ config: await clientConfig() })
  } catch (err) {
    next(err)
  }
})

export default router
