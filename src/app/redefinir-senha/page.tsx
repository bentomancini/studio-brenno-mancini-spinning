import { AuthScreen } from '@/components/auth-screen';
export const metadata = { title: 'Nova senha' };
export default async function Page({ searchParams }: { searchParams: Promise<{ convite?: string }> }) { const params = await searchParams; return <AuthScreen mode="reset" invited={params.convite === '1'} />; }
