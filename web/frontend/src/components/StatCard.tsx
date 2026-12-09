import type { ReactNode } from "react";
import { Card, CardContent, CardDescription, CardTitle } from "./ui/card";

export function StatCard({ title, value, description }: { title: string; value: ReactNode; description?: string }) {
  return (
    <Card>
      <CardContent className="p-0">
        <CardTitle className="text-sm font-medium text-gray-500 dark:text-gray-400">{title}</CardTitle>
        <p className="mt-1 text-2xl font-semibold text-gray-900 dark:text-white">{value}</p>
        {description && <CardDescription className="mt-1">{description}</CardDescription>}
      </CardContent>
    </Card>
  );
}
