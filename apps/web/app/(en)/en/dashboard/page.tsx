import type { Metadata } from 'next';
import DashboardHome from '../../../_components/DashboardHome';
import { loadOwnerData } from '../../../_components/owner';
export const metadata: Metadata = { title: 'Dashboard', description: 'Manage Sentinel and your Discord server loggers.', robots: { index: false, follow: true } };
export default async function Page() { return <DashboardHome locale="en" owner={await loadOwnerData()} />; }
