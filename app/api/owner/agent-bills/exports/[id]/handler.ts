import { Readable } from 'node:stream';
import { NextResponse } from 'next/server';
import type { NextAuthRequest } from 'next-auth';
import type { AuditActor } from '@/lib/audit-log';
import { UnauthorizedError } from '@/lib/auth/errors';
import { requireSessionPermission } from '@/lib/auth/permissions';
import {
  AgentMonthlyBillExportFailedError,
  AgentMonthlyBillExportNotFoundError,
  AgentMonthlyBillExportNotReadyError,
  AgentMonthlyBillExportUnavailableError,
  prepareAgentMonthlyBillExportDownload,
  readAgentMonthlyBillExportFileInfo,
} from '@/lib/agent-monthly-billing/export';


type Context = { params: Promise<{ id: string }> };

export async function handleAgentMonthlyBillExportDownload(request: NextAuthRequest, context: Context): Promise<Response> {
  return respondWithExport(request, context, prepareAgentMonthlyBillExportDownload);
}

/** 只查询文件信息。不单独提供时，Next.js 会用下载处理函数应答并计为一次下载。 */
export async function handleAgentMonthlyBillExportHead(request: NextAuthRequest, context: Context): Promise<Response> {
  return respondWithExport(request, context, readAgentMonthlyBillExportFileInfo);
}

async function respondWithExport(
  request: NextAuthRequest,
  context: Context,
  read: (id: string, actor: AuditActor) => Promise<{ stream?: Readable; byteLength: number; fileName: string }>,
): Promise<Response> {
  let actor;
  try {
    actor = await requireSessionPermission('bill:view:all', request.auth);
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      return NextResponse.json({ error: '未授权' }, { status: 401 });
    }
    throw error;
  }

  const { id } = await context.params;
  try {
    const artifact = await read(id, actor);
    return new Response(
      artifact.stream ? (Readable.toWeb(artifact.stream) as ReadableStream<Uint8Array>) : null,
      {
        headers: {
          'Content-Type':
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': attachmentHeader(artifact.fileName),
          'Content-Length': String(artifact.byteLength),
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      },
    );
  } catch (error) {
    if (error instanceof AgentMonthlyBillExportNotReadyError) {
      return NextResponse.json(
        { error: '导出文件正在生成' },
        { status: 409, headers: { 'Retry-After': '5' } },
      );
    }
    if (error instanceof AgentMonthlyBillExportUnavailableError) {
      return NextResponse.json(
        { error: '导出文件暂时无法读取，请稍后重试' },
        { status: 503, headers: { 'Retry-After': '5' } },
      );
    }
    if (error instanceof AgentMonthlyBillExportFailedError) {
      return NextResponse.json(
        { error: '导出文件生成失败，请重新导出' },
        { status: 410 },
      );
    }
    if (error instanceof AgentMonthlyBillExportNotFoundError) {
      return NextResponse.json(
        { error: '导出文件不存在或已过期' },
        { status: 404 },
      );
    }
    throw error;
  }
}


function attachmentHeader(fileName: string): string {
  const ascii =
    fileName
      .normalize('NFKD')
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'agent-monthly-bills.xlsx';
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}
