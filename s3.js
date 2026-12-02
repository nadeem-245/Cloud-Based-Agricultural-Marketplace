'use strict';
const crypto = require('node:crypto');

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const sha256Hex = data => crypto.createHash('sha256').update(data).digest('hex');

function createS3Client(env = process.env) {
  const bucket = (env.S3_BUCKET || '').trim();
  const region = (env.AWS_REGION || env.AWS_DEFAULT_REGION || 'ap-south-1').trim();
  const prefix = (env.S3_PREFIX || 'uploads').replace(/^\/+|\/+$/g, '');
  const publicBaseUrl = (env.S3_PUBLIC_URL || '').replace(/\/+$/, '');
  const enabled = Boolean(bucket);

  let cachedImds = null;

  async function getCredentials() {
    if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
      return {
        accessKeyId: env.AWS_ACCESS_KEY_ID.trim(),
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY.trim(),
        sessionToken: env.AWS_SESSION_TOKEN ? env.AWS_SESSION_TOKEN.trim() : ''
      };
    }
    if (cachedImds && cachedImds.expiresAt > Date.now() + 60_000) {
      return cachedImds;
    }
    // Fetch EC2 IAM Role temporary credentials via IMDSv2
    const tokenRes = await fetch('http://169.254.169.254/latest/api/token', {
      method: 'PUT',
      headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '21600' },
      signal: AbortSignal.timeout(2000)
    });
    if (!tokenRes.ok) throw new Error('Unable to obtain EC2 IMDSv2 token for S3');
    const imdsToken = await tokenRes.text();
    const roleRes = await fetch('http://169.254.169.254/latest/meta-data/iam/security-credentials/', {
      headers: { 'X-aws-ec2-metadata-token': imdsToken },
      signal: AbortSignal.timeout(2000)
    });
    if (!roleRes.ok) throw new Error('No IAM role attached to EC2 instance');
    const roleName = (await roleRes.text()).trim().split('\n')[0];
    const credRes = await fetch(
      `http://169.254.169.254/latest/meta-data/iam/security-credentials/${encodeURIComponent(roleName)}`,
      { headers: { 'X-aws-ec2-metadata-token': imdsToken }, signal: AbortSignal.timeout(2000) }
    );
    if (!credRes.ok) throw new Error('Failed to load IAM role credentials');
    const data = await credRes.json();
    cachedImds = {
      accessKeyId: data.AccessKeyId,
      secretAccessKey: data.SecretAccessKey,
      sessionToken: data.Token || '',
      expiresAt: Date.parse(data.Expiration) || Date.now() + 1800_000
    };
    return cachedImds;
  }

  function objectKey(relativePath) {
    return prefix ? `${prefix}/${relativePath}` : relativePath;
  }

  async function signedRequest(method, relativePath, body = null, contentType = '') {
    const creds = await getCredentials();
    const host = `${bucket}.s3.${region}.amazonaws.com`;
    const key = objectKey(relativePath);
    const canonicalUri = '/' + key.split('/').map(encodeURIComponent).join('/');
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(body || Buffer.alloc(0));

    const headers = {
      host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate
    };
    if (contentType) headers['content-type'] = contentType;
    if (creds.sessionToken) headers['x-amz-security-token'] = creds.sessionToken;

    const sortedKeys = Object.keys(headers).sort();
    const canonicalHeaders = sortedKeys.map(k => `${k}:${headers[k]}\n`).join('');
    const signedHeaders = sortedKeys.join(';');
    const canonicalRequest = [method, canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const scope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');

    const kDate = hmac(`AWS4${creds.secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, 's3');
    const kSigning = hmac(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

    headers.Authorization = `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    delete headers.host;

    return fetch(`https://${host}${canonicalUri}`, {
      method,
      headers,
      body: body || undefined,
      signal: AbortSignal.timeout(15_000)
    });
  }

  return {
    enabled,
    bucket,
    region,
    publicBaseUrl,
    async putObject(relativePath, buffer, contentType) {
      const res = await signedRequest('PUT', relativePath, buffer, contentType);
      if (!res.ok) throw new Error(`S3 upload failed (${res.status})`);
    },
    async getObject(relativePath) {
      return signedRequest('GET', relativePath);
    },
    async deleteObject(relativePath) {
      try {
        await signedRequest('DELETE', relativePath);
      } catch {
        // Best-effort cleanup so a transient S3 delete failure does not block product edits
      }
    }
  };
}

module.exports = { createS3Client };
