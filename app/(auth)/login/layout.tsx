// 独立登录页复用移动端的动态视口、安全区和 44px 触控规则。
export default function LoginLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="worker-viewport worker-safe-inline worker-safe-top worker-safe-bottom flex items-center justify-center">
      {children}
    </main>
  );
}
