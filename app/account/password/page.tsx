import Link from 'next/link';
import { buttonVariants } from '@/components/ui/button';
import { redirect } from 'next/navigation';
import { getSession } from '@/lib/auth/session';
import { ChangePasswordForm } from '@/components/business/auth/ChangePasswordForm';

export const metadata = {
  title: '修改密码',
};

export default async function ChangePasswordPage() {
  const session = await getSession();
  if (!session) redirect('/login?from=/account/password');

  return (
    // main + touch-viewport：这条路由同样在 (admin)/(worker) 壳之外，
    // 既没有地标也拿不到 44px 触控兜底。见 app/(auth)/login/layout.tsx。
    <main className="touch-viewport min-h-screen flex items-center justify-center p-4">
      <div className="w-full min-w-0 max-w-sm space-y-6">
        <h1 className="text-2xl font-semibold">修改密码</h1>
        <ChangePasswordForm />
        <Link href="/" className={buttonVariants({ variant: 'outline', className: 'min-h-11 w-full' })}>
          返回首页
        </Link>
      </div>
    </main>
  );
}
