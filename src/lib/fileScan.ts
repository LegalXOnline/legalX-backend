/**
 * Where a virus scanner plugs in. There is none yet, so every file comes back
 * 'not_scanned' and is let through. A file found infected is refused before it is
 * stored (see storeDeliverable in routes/orders.ts).
 */
export type ScanResult = 'clean' | 'infected' | 'not_scanned'

export async function scanFile(_file: { buffer: Buffer; mime: string }): Promise<ScanResult> {
  return 'not_scanned'
}
