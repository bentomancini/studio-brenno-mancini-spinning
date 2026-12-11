import type { Metadata } from 'next';
import { PublicPage, RulesContent } from '@/components/public-site';

export const metadata: Metadata = {
  title: 'Regras do Studio',
  description: 'Como reservar, cancelar e usar seu plano no Studio Brenno Mancini.',
  alternates: { canonical: 'https://studio-brenno-mancini-spinning.vercel.app/regras' },
  robots: { index: true, follow: true },
};

export default function Page() {
  return <PublicPage title="Regras do Studio" description="Como reservar, cancelar e usar seu plano. Simples assim."><RulesContent /></PublicPage>;
}
