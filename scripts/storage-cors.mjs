import { PutBucketCorsCommand, S3Client } from '@aws-sdk/client-s3'

const bucket = process.env.NEON_STORAGE_BUCKET?.trim() || process.env.S3_BUCKET?.trim()
const endpoint = process.env.AWS_ENDPOINT_URL_S3?.trim()
const region = process.env.AWS_REGION?.trim()
const accessKeyId = process.env.AWS_ACCESS_KEY_ID?.trim()
const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY?.trim()

if (!bucket || !endpoint || !region || !accessKeyId || !secretAccessKey) {
  console.error('Missing NEON_STORAGE_BUCKET or AWS_* storage environment variables.')
  process.exit(1)
}

const configured = process.env.APP_ORIGINS || process.env.APP_URL || ''
const origins = [
  ...configured.split(',').map((value) => value.trim()).filter(Boolean),
  'http://localhost:5173',
  'http://127.0.0.1:5173',
]
const allowedOrigins = [...new Set(origins)]

const client = new S3Client({
  endpoint,
  region,
  forcePathStyle: true,
  requestChecksumCalculation: 'WHEN_REQUIRED',
  credentials: {
    accessKeyId,
    secretAccessKey,
    ...(process.env.AWS_SESSION_TOKEN?.trim()
      ? { sessionToken: process.env.AWS_SESSION_TOKEN.trim() }
      : {}),
  },
})

await client.send(
  new PutBucketCorsCommand({
    Bucket: bucket,
    CORSConfiguration: {
      CORSRules: [
        {
          AllowedHeaders: ['*'],
          AllowedMethods: ['GET', 'PUT'],
          AllowedOrigins: allowedOrigins,
          ExposeHeaders: [],
          MaxAgeSeconds: 9000,
        },
      ],
    },
  }),
)

console.log(`CORS configured for ${bucket}: ${allowedOrigins.join(', ')}`)
