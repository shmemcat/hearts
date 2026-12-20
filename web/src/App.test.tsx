import { render, screen, waitFor } from "@testing-library/react";
import { HelmetProvider } from "react-helmet-async";
import { MemoryRouter } from "react-router-dom";
import App from "./App";

describe("App route code-splitting", () => {
   it("renders the eagerly loaded home route", async () => {
      render(
         <HelmetProvider>
            <MemoryRouter initialEntries={["/"]}>
               <App />
            </MemoryRouter>
         </HelmetProvider>
      );
      await waitFor(() => {
         expect(screen.getByText("HEARTS")).toBeInTheDocument();
      });
   });

   it("renders a lazy-loaded non-home route through Suspense", async () => {
      render(
         <HelmetProvider>
            <MemoryRouter initialEntries={["/rules"]}>
               <App />
            </MemoryRouter>
         </HelmetProvider>
      );
      await waitFor(() => {
         expect(screen.getByText("RULES")).toBeInTheDocument();
      });
   });
});
