const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { DIRS } = require('./paths.cjs')
const { writeAtomicBy } = require('./safe-write.cjs')

const MAX_PLAIN_BYTES = 2 * 1024 * 1024
const MAX_CIPHER_BYTES = MAX_PLAIN_BYTES + 64 * 1024
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000

function systemStorage() {
  return require('electron').safeStorage
}

function replayStore(directory, storage = systemStorage) {
  // A fixed number of slots bounds disk use without enumerating task histories.
  // The full owner digest is authenticated inside the ciphertext. Slot collisions are cache misses.
  const fileFor = (owner) => path.join(directory, `${owner.slice(0, 2)}.bin`)
  function usableStorage() {
    const candidate = storage()
    if (!candidate?.isEncryptionAvailable() || candidate.getSelectedStorageBackend?.() === 'basic_text') return undefined
    return candidate
  }
  return {
    read(owner) {
      try {
        const backend = usableStorage()
        if (!backend) return undefined
        const file = fileFor(owner)
        const stat = fs.lstatSync(file)
        if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_CIPHER_BYTES) return undefined
        const fd = fs.openSync(file, 'r')
        let sealed
        try {
          const buffer = Buffer.alloc(MAX_CIPHER_BYTES + 1)
          const bytes = fs.readSync(fd, buffer, 0, buffer.length, null)
          if (bytes !== stat.size) return undefined
          sealed = buffer.subarray(0, bytes)
        } finally { fs.closeSync(fd) }
        const text = backend.decryptString(sealed)
        if (Buffer.byteLength(text) > MAX_PLAIN_BYTES) return undefined
        const envelope = JSON.parse(text)
        const age = Date.now() - envelope?.savedAt
        if (envelope?.version !== 1 || envelope.owner !== owner || !Number.isSafeInteger(age) ||
            age < 0 || age >= RETENTION_MS) return undefined
        return envelope.value
      } catch { return undefined }
    },
    clear(owner) {
      // Keep slot ownership checks identical to reads, including for collisions.
      if (this.read(owner) !== undefined) this.write(owner, null)
    },
    write(owner, value) {
      try {
        const backend = usableStorage()
        if (!backend) return false
        const text = JSON.stringify({ version: 1, owner, savedAt: Date.now(), value })
        if (Buffer.byteLength(text) > MAX_PLAIN_BYTES) return false
        const sealed = backend.encryptString(text)
        if (!Buffer.isBuffer(sealed) || sealed.length <= 0 || sealed.length > MAX_CIPHER_BYTES) return false
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
        if (!fs.lstatSync(directory).isDirectory()) return false
        writeAtomicBy(fileFor(owner), (tmp) => fs.writeFileSync(tmp, sealed, { mode: 0o600, flag: 'wx' }))
        return true
      } catch { return false }
    },
  }
}

function replayOwner({ taskId, sessionId, collabSubStep, delegated }) {
  if (collabSubStep || delegated || typeof taskId !== 'string' || !taskId || typeof sessionId !== 'string' || !sessionId) return undefined
  return createHash('sha256').update(JSON.stringify([sessionId, taskId])).digest('hex')
}

function defaultStore() {
  return replayStore(path.join(DIRS.data, 'native-replay-v1'))
}

module.exports = { replayStore, replayOwner, defaultStore, MAX_PLAIN_BYTES }
