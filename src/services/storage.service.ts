import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  CopyObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Readable } from 'stream';
import { ConfigurationError } from '../types/exceptions';

/**
 * Wraps all Cloudflare R2 (S3-compatible) operations.
 *
 * Boot-safety: this class reads NO environment at import or construction time.
 * The S3 client and bucket are resolved lazily on the first method call. If the
 * R2_* credentials are absent, that first call throws ConfigurationError
 * ('R2 storage not configured') — the server still boots and every non-storage
 * route keeps working; only storage operations fail, with a clean 503.
 */
class StorageService {
  private client: S3Client | null = null;
  private bucketName: string | null = null;

  /** True when the three R2 credentials needed to sign requests are present. */
  static isConfigured(): boolean {
    return Boolean(
      process.env.R2_ACCOUNT_ID &&
      process.env.R2_ACCESS_KEY_ID &&
      process.env.R2_SECRET_ACCESS_KEY,
    );
  }

  private config(): { client: S3Client; bucket: string } {
    if (this.client && this.bucketName) {
      return { client: this.client, bucket: this.bucketName };
    }
    const accountId = process.env.R2_ACCOUNT_ID;
    const accessKeyId = process.env.R2_ACCESS_KEY_ID;
    const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
    if (!accountId || !accessKeyId || !secretAccessKey) {
      throw new ConfigurationError('R2 storage not configured');
    }
    this.client = new S3Client({
      region: 'auto',
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId, secretAccessKey },
    });
    this.bucketName = process.env.R2_BUCKET_NAME || 'hpx-eigen-mandates';
    return { client: this.client, bucket: this.bucketName };
  }

  async generateUploadUrl(
    key: string,
    contentType: string,
    maxSizeBytes: number,
    expiresIn: number = 900,
  ): Promise<{ url: string; expiresAt: Date }> {
    const { client, bucket } = this.config();
    const command = new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      ContentType: contentType,
      ContentLength: maxSizeBytes,
    });
    const url = await getSignedUrl(client, command, { expiresIn });
    return { url, expiresAt: new Date(Date.now() + expiresIn * 1000) };
  }

  async generateViewUrl(
    key: string,
    expiresIn: number = 900,
  ): Promise<{ url: string; expiresAt: Date }> {
    const { client, bucket } = this.config();
    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: key,
    });
    const url = await getSignedUrl(client, command, { expiresIn });
    return { url, expiresAt: new Date(Date.now() + expiresIn * 1000) };
  }

  async headObject(key: string): Promise<{ exists: boolean; contentLength?: number; contentType?: string; etag?: string }> {
    const { client, bucket } = this.config();
    try {
      const res = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return { exists: true, contentLength: res.ContentLength, contentType: res.ContentType, etag: res.ETag };
    } catch (err: any) {
      if (err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404) {
        return { exists: false };
      }
      throw err;
    }
  }

  /** Download the whole object into a Buffer. Used to stream a staged upload to
   *  the virus scanner before promotion. Size-capped upstream: 5 MB on the mandate
   *  path, 25 MB on the document path (src/domain/document-upload.ts), so one concurrent
   *  document upload can hold 25 MB resident here. */
  async getObjectBytes(key: string): Promise<Buffer> {
    const { client, bucket } = this.config();
    const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const body = res.Body as { transformToByteArray?: () => Promise<Uint8Array> } | undefined;
    if (!body?.transformToByteArray) throw new Error('R2 object body is not readable.');
    return Buffer.from(await body.transformToByteArray());
  }

  /**
   * One read of an object, optionally ranged. `range` is forwarded to R2 verbatim when present —
   * the CALLER decides what is forwardable (see the single-byte-range syntax gate in
   * documentation.router.ts); this method never inspects or rewrites it. R2 then answers 206 with
   * ContentRange set, or throws InvalidRange when the range is syntactically valid but
   * unsatisfiable. Pass `undefined` for a full-body read.
   *
   * The SDK v3 Node runtime returns Body as a Readable, so nothing is buffered here: the caller
   * pipes it straight to a socket.
   */
  async getObject(key: string, range?: string): Promise<{
    body: Readable;
    contentLength?: number;
    contentRange?: string;
    contentType?: string;
    etag?: string;
  }> {
    const { client, bucket } = this.config();
    const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: range }));
    if (!res.Body) throw new Error('R2 object body is empty.');
    return {
      body: res.Body as Readable,
      contentLength: res.ContentLength,
      contentRange: res.ContentRange,
      contentType: res.ContentType,
      etag: res.ETag,
    };
  }

  /** Stream an object's bytes (no whole-file buffering). Used to pipe each document into a
   *  streaming ZIP without staging large files in memory or on disk. */
  async getObjectStream(key: string): Promise<Readable> {
    return (await this.getObject(key)).body;
  }

  async deleteObject(key: string): Promise<void> {
    const { client, bucket } = this.config();
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  }

  /** List objects under a prefix, one page (<=1000). Used by the staging-sweep worker. */
  async listObjects(prefix: string, continuationToken?: string): Promise<{ objects: Array<{ key: string; lastModified?: Date }>; nextToken?: string }> {
    const { client, bucket } = this.config();
    const res = await client.send(new ListObjectsV2Command({
      Bucket: bucket, Prefix: prefix, ContinuationToken: continuationToken, MaxKeys: 1000,
    }));
    const objects = (res.Contents ?? []).map((o) => ({ key: o.Key!, lastModified: o.LastModified }));
    return { objects, nextToken: res.IsTruncated ? res.NextContinuationToken : undefined };
  }

  async copyObject(sourceKey: string, destKey: string): Promise<void> {
    const { client, bucket } = this.config();
    await client.send(new CopyObjectCommand({
      Bucket: bucket,
      CopySource: `${bucket}/${sourceKey}`,
      Key: destKey,
    }));
  }
}

export const storageService = new StorageService();
export const isStorageConfigured = StorageService.isConfigured;
