export interface PortableUpdateStatus {
  build: {
    version: string | null
    buildTime: string | null
    gitCommit: string | null
    channel: 'candidate' | 'release' | null
    gitDirty: boolean | null
    manifestHash: string
  } | null
  repository?: string
  sync: {
    state: 'unmanaged' | 'clean' | 'unknown' | 'preparing' | 'pending' | 'rolling-back'
    directory?: string
    transaction?: string
    backup?: string | null
    legacyBackupDirectory?: string
    actions?: Array<'--resume' | '--rollback'>
  }
}
