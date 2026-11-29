import { ProtectedScreen } from '@/components/protected-screen';
import { StudentPlans } from '@/components/billing-screens';
export const metadata = { title: 'Planos' };
export default function Page() { return <ProtectedScreen path="/aluno/planos"><StudentPlans /></ProtectedScreen>; }
