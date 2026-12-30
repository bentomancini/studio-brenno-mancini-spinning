import { ProtectedScreen } from '@/components/protected-screen';
import { AdminPayments } from '@/components/billing-screens';
export const metadata = { title: 'Pagamentos' };
export default function Page() { return <ProtectedScreen path="/admin/pagamentos" admin finance><AdminPayments /></ProtectedScreen>; }
