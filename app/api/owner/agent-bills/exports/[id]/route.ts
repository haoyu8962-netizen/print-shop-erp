import { auth } from '@/lib/auth/config';
import { handleAgentMonthlyBillExportDownload, handleAgentMonthlyBillExportHead } from './handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = auth(handleAgentMonthlyBillExportDownload);
export const HEAD = auth(handleAgentMonthlyBillExportHead);
