export type SpecialModelOperation =
  'transcribe' | 'speech' | 'video' | 'embedding' | 'rerank' | 'image'

export interface SpecialModelAsset {
  base64?: string
  mime?: string
  url?: string
}

export type SpecialModelResult =
  | {
      ok: false
      status: 'failed'
      error: string
      code?: string
      httpStatus?: number
      jobId?: string
    }
  | { ok: true; status: 'pending'; jobId: string; providerStatus?: string }
  | ({
      ok: true
      status: 'succeeded'
      text?: string
      jobId?: string
      images?: SpecialModelAsset[]
      embeddings?: number[][]
      results?: { index: number; score: number }[]
    } & SpecialModelAsset)

export interface SpecialModelRequest {
  providerId: string
  model: string
  operation: SpecialModelOperation
  input: Record<string, unknown>
}
