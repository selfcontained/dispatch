// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { AuthContext } from "@/contexts/auth-context-core";
import { AuthLayout } from "@/layouts/auth-layout";
import { LoginRoute } from "./login-page";
afterEach(cleanup);
it.each([AuthLayout, LoginRoute])(
  "shows updating without mounting a login form",
  (Component) => {
    render(
      <MemoryRouter>
        <AuthContext.Provider
          value={{
            authState: "updating",
            exposed: false,
            handleAuthenticated: () => {},
            handleLogout: async () => {},
            retryAuth: () => {},
          }}
        >
          <Component />
        </AuthContext.Provider>
      </MemoryRouter>
    );
    expect(screen.getByRole("status").textContent).toContain(
      "Dispatch is updating"
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  }
);
