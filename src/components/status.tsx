import { CheckCircle2, CircleDashed, CircleAlert, TriangleAlert, XCircle } from "lucide-react";

import { cn } from "@/lib/utils";

/**
 * Fixed status palette (good / warning / serious / critical). Status colors
 * always come with an icon and a text label, never color alone.
 */
export const STATUS_COLORS = {
  good: "#0aac23",
  warning: "#fbb315",
  serious: "#f18a59",
  critical: "#dc3c3d",
} as const;

export type Tone = keyof typeof STATUS_COLORS | "neutral";

const ICONS = {
  good: CheckCircle2,
  warning: TriangleAlert,
  serious: CircleAlert,
  critical: XCircle,
  neutral: CircleDashed,
};

export function StatusLabel({
  tone,
  label,
  className,
}: {
  tone: Tone;
  label: string;
  className?: string;
}) {
  const Icon = ICONS[tone];
  return (
    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap", className)}>
      <Icon
        className="size-3.5 shrink-0"
        style={{ color: tone === "neutral" ? "var(--muted-foreground)" : STATUS_COLORS[tone] }}
        aria-hidden
      />
      <span>{label}</span>
    </span>
  );
}
