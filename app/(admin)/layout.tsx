import { ReactNode, Suspense } from "react";
import { requireAdminPage } from "@/lib/require-admin";
import AdminLayoutClient from "@/components/admin/AdminLayoutClient";

async function AdminAuthGate({ children }: { children: ReactNode }) {
  await requireAdminPage();
  return <AdminLayoutClient>{children}</AdminLayoutClient>;
}

export default function AdminGroupLayout({ children }: { children: ReactNode }) {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center">
          <div className="w-10 h-10 border-4 border-blue-600 border-t-transparent rounded-full animate-spin" />
        </div>
      }
    >
      <AdminAuthGate>{children}</AdminAuthGate>
    </Suspense>
  );
}
