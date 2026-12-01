import {
  Activity,
  Bot,
  ChevronLeft,
  Settings,
  ListTodo,
  Share2,
} from "lucide-react";
import React from "react";

import { TooltipProvider } from "@/components/ui/tooltip";
import { IconButton } from "@/components/ui/icon-button";
import { SheetClose } from "@/components/ui/sheet";
import { useIconColor } from "@/hooks/use-icon-color";
import { useInstanceName } from "@/hooks/use-instance-name";
import { cn } from "@/lib/utils";

export type NavSection =
  | "agents"
  | "tasks"
  | "automations"
  | "activity"
  | "settings";

type SidebarNavBarProps = {
  activeSection?: NavSection;
  onNavigate: (section: NavSection) => void;
  pulsingNavItem?: string | null;
  triggerNavAnimation?: (navItem: string) => void;
};

export function SidebarNavBar({
  activeSection,
  onNavigate,
  pulsingNavItem,
  triggerNavAnimation,
}: SidebarNavBarProps): JSX.Element {
  const triggerNavAnimationForKey = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    navItem: string
  ): void => {
    if (event.key === "Enter" || event.key === " ") {
      triggerNavAnimation?.(navItem);
    }
  };

  const items: Array<{ id: NavSection; icon: typeof Bot; label: string }> = [
    { id: "agents", icon: Bot, label: "Agents" },
    { id: "tasks", icon: ListTodo, label: "Tasks" },
    { id: "automations", icon: Share2, label: "Automations" },
    { id: "activity", icon: Activity, label: "Activity" },
    { id: "settings", icon: Settings, label: "Settings" },
  ];

  return (
    <TooltipProvider delayDuration={120}>
      <div className="flex items-center justify-around border-t border-edge pt-5 pb-safe-5 md:pt-3">
        {items.map(({ id, icon: Icon, label }) => (
          <IconButton
            key={id}
            side="top"
            size="icon-nav"
            onPointerDown={() => triggerNavAnimation?.(id)}
            onKeyDown={(event) => triggerNavAnimationForKey(event, id)}
            onClick={() => onNavigate(id)}
            label={label}
            aria-current={activeSection === id ? "page" : undefined}
            data-testid={`${id}-button`}
            className={cn(
              activeSection === id && "text-primary hover:text-primary/soft",
              pulsingNavItem === id && "animate-sidebar-nav-pulse"
            )}
          >
            <Icon />
          </IconButton>
        ))}
      </div>
    </TooltipProvider>
  );
}

type SidebarShellProps = {
  activeSection?: NavSection;
  onNavigate: (section: NavSection) => void;
  onRequestClose?: () => void;
  closeButtonIcon?: "chevron" | "x";
  pulsingNavItem?: string | null;
  triggerNavAnimation?: (navItem: string) => void;
  children: React.ReactNode;
};

export function SidebarShell({
  activeSection,
  onNavigate,
  onRequestClose,
  closeButtonIcon = "x",
  pulsingNavItem,
  triggerNavAnimation,
  children,
}: SidebarShellProps): JSX.Element {
  const { iconColor } = useIconColor();
  const { instanceName } = useInstanceName();

  return (
    <aside
      data-testid="sidebar-shell"
      className="flex h-full min-h-0 w-full flex-col text-foreground"
    >
      <div className="flex min-h-14 items-center px-3 pt-safe">
        <div className="flex items-center gap-2">
          <img
            src={`/icons/${iconColor}/brand-icon.svg`}
            alt=""
            className="h-7 w-7 shrink-0 object-contain"
          />
          <div className="flex min-w-0 flex-col justify-center">
            <div className="text-body-md font-semibold uppercase tracking-widest text-foreground">
              Dispatch
            </div>
            {instanceName ? (
              <div
                title={instanceName}
                className="truncate text-label-sm leading-tight text-muted-foreground"
              >
                {instanceName}
              </div>
            ) : null}
          </div>
        </div>
        {onRequestClose ? (
          <div className="ml-auto">
            {closeButtonIcon === "chevron" ? (
              <IconButton onClick={onRequestClose} label="Close sidebar">
                <ChevronLeft />
              </IconButton>
            ) : (
              <SheetClose onClick={onRequestClose} />
            )}
          </div>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">{children}</div>

      <SidebarNavBar
        activeSection={activeSection}
        onNavigate={onNavigate}
        pulsingNavItem={pulsingNavItem}
        triggerNavAnimation={triggerNavAnimation}
      />
    </aside>
  );
}
