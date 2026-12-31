import { Router, Request, Response } from 'express'
import { appVersion } from '../lib/appVersion'

/** What an app asks before anything else, signed in or not. Public. */
const router = Router()

// GET /api/app/version[?app=lawyer]
router.get('/version', (req: Request, res: Response) => {
  res.json(appVersion(req.query.app === 'lawyer' ? 'lawyer' : 'client'))
})

export default router
