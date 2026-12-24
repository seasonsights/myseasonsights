import React from "react";
import { createRoot } from "react-dom/client";
import AdminPortal from "./AdminPortal.jsx";
import "./admin.css";
import "./admin-login.css";

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <AdminPortal />
  </React.StrictMode>,
);
