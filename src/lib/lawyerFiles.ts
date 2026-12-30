/**
 * The files a lawyer uploads about themselves, and where they may point.
 *
 * A path is sent back to us by the browser after the upload, and everything in
 * the bucket can be signed by the server. So a path is only believed when it is
 * the caller's own folder and the right kind of document for the field.
 */

export const LAWYER_DOC_TYPES = ['profile_photo', 'enrolment_cert', 'bar_id_front', 'bar_id_back', 'govt_id'] as const
export type LawyerDocType = (typeof LAWYER_DOC_TYPES)[number]

export const lawyerFilePath = (lawyerId: string, type: LawyerDocType, ext: string, at = Date.now()): string =>
  `${lawyerId}/${type}-${at}.${ext}`

/** Whether `path` is one lawyerFilePath() makes for this lawyer and document. */
export function isLawyerFile(path: unknown, lawyerId: string, type: LawyerDocType): path is string {
  if (typeof path !== 'string') return false
  const start = `${lawyerId}/${type}-`
  return path.startsWith(start) && /^\d{1,20}\.(jpg|png|pdf)$/.test(path.slice(start.length))
}
