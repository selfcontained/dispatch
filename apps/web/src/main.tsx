import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { restoreLaunchCache } from "./hooks/launch-target-cache";
import React from "react";
import ReactDOM from "react-dom/client";
import { RouterProvider } from "react-router-dom";
import { router } from "./router";
import { TooltipProvider } from "./components/ui/tooltip";
import { initPWAUpdate } from "./lib/pwa-update";
import { installPreviewInspector } from "@dispatch/browser-extension/src/lib/preview-inspector";
import "./index.css";

if (
  import.meta.env.DEV &&
  window.parent !== window &&
  import.meta.env.VITE_DISPATCH_PREVIEW_ORIGINS
) {
  const origins = String(import.meta.env.VITE_DISPATCH_PREVIEW_ORIGINS)
    .split(",")
    .map((origin) => origin.trim());
  const dispose = installPreviewInspector(origins);
  import.meta.hot?.dispose(dispose);
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: 1,
      refetchOnWindowFocus: true,
    },
  },
});

restoreLaunchCache(queryClient);

initPWAUpdate();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>
  </React.StrictMode>
);
