import { redirect } from 'next/navigation';
import { AuthScreen } from '@/components/auth-screen';
import { signedInHome } from '@/lib/server/page-auth';
export const metadata = { title: 'Entrar' };
export default async function Page({ searchParams }: { searchParams: Promise<{ returnTo?: string; result?: string }> }) { const params = await searchParams; const home = params.result ? null : await signedInHome(params.returnTo); if (home) redirect(home); return <AuthScreen mode="login" returnTo={params.returnTo} result={params.result} />; }
