import { NextResponse } from 'next/server';
import { BundleExpiredError, BundleNotFoundError, BundleNotReadyError, getDownloadableBundle, recordBundleDownload } from '@/lib/cdr/bundle';
import { consumeCdrDownloadRateLimit } from '@/lib/cdr/download-rate-limit';
import { signBundleDownloadUrl } from '@/lib/cdr/download-url';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

const privateHeaders = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };

// External recipients use a 256-bit bearer token. No session is required;
// database IDs and legacy CUID links never authorize a download.
export async function GET(req: Request, { params }: Context): Promise<Response> {
  return redirectToBundle(req, (await params).id, 'GET');
}

/** 只查询文件信息：核对与下载相同，不计下载次数。 */
export async function HEAD(req: Request, { params }: Context): Promise<Response> {
  return redirectToBundle(req, (await params).id, 'HEAD');
}

async function redirectToBundle(req: Request, token: string, method: 'GET' | 'HEAD'): Promise<Response> {
  try {
    if (!(await consumeCdrDownloadRateLimit(req.headers))) {
      return NextResponse.json({ error: '请求过于频繁，请稍后重试' }, {
        status: 429, headers: { ...privateHeaders, 'Retry-After': '1' },
      });
    }
  } catch {
    return NextResponse.json({ error: '下载服务暂不可用，请稍后重试' }, { status: 503, headers: privateHeaders });
  }
  try {
    const bundle = await getDownloadableBundle(token);
    if (bundle.zipFileUrl.startsWith('mock://')) {
      return NextResponse.json({ error: 'CDR 下载暂不可用，请联系管理员' }, { status: 503, headers: privateHeaders });
    }
    const location = signBundleDownloadUrl(bundle, method);
    if (method === 'GET') await recordBundleDownload(bundle.id);
    return new NextResponse(null, { status: 302, headers: { ...privateHeaders, Location: location } });
  } catch (error) {
    if (error instanceof BundleNotFoundError || error instanceof BundleExpiredError) {
      return NextResponse.json({ error: '链接已失效或不存在，请联系管理员重新生成' }, { status: 404, headers: privateHeaders });
    }
    if (error instanceof BundleNotReadyError) {
      return NextResponse.json({ error: error.status === 'FAILED' ? '下载包生成失败' : '下载包正在生成' }, {
        status: 409, headers: { ...privateHeaders, 'Retry-After': '5' },
      });
    }
    return NextResponse.json({ error: '下载服务暂不可用，请联系管理员' }, { status: 503, headers: privateHeaders });
  }
}
