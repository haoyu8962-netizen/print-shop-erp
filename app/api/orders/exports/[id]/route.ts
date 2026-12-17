import { auth } from '@/lib/auth/config';
import { handleOrderExportDownload, handleOrderExportHead } from './handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = auth(handleOrderExportDownload);
export const HEAD = auth(handleOrderExportHead);
