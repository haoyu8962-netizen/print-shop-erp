import { redirect } from 'next/navigation';
import { COMPANY_NAME } from '@/lib/app-brand';
import { LoginForm } from '@/components/business/auth/LoginForm';
import { getSession } from '@/lib/auth/session';
import { safeInternalPath } from '@/lib/auth/redirect';

export const metadata = {
  title: '登录',
};

type PageProps = {
  searchParams: Promise<{ from?: string }>;
};

export default async function LoginPage({ searchParams }: PageProps) {
  const session = await getSession();
  const { from } = await searchParams;
  // Guard against open-redirect via `?from=//evil` .
  const safeFrom = safeInternalPath(from);

  if (session) {
    redirect(safeFrom);
  }

  return (
    <div className="w-full min-w-0 max-w-sm space-y-8 text-balance">
      <h1 className="text-2xl font-semibold">{COMPANY_NAME}</h1>
      <LoginForm from={safeFrom} />
    </div>
  );
}
